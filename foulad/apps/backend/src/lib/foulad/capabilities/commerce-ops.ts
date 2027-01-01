import { VEND_AFTER_PAYMENT, vendOrderReason } from "../vend-reference"
import { inventoryByVariant } from "../inventory-by-variant"
import { stockAttention } from "../catalog-extras"
import { z } from "zod"
import { ThemeTokens } from "../theme"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { Sum, currencyKey, isKnownCurrency } from "../currency-totals"
import { boundedPeriodOrders } from "../report-reads"
import { salesSummaryFromDb } from "../sales-aggregates"
import { compareRow, summariseSales } from "../currency-reports"
import { createCampaignsWorkflow, createPromotionsWorkflow, deleteCampaignsWorkflow, updateCampaignsWorkflow, updatePromotionsStatusWorkflow, updatePromotionsWorkflow } from "@medusajs/medusa/core-flows"
import { assertDeletable, assertWindow, iso, parseInstant, scheduleState, widensDiscount, windowOf } from "../promotion-schedule"
import { defineCapability } from "../registry"
import { TenantScope, scopedProductIds } from "../scope"
import { FouladError } from "../errors"
import { TENANT_MODULE } from "../../../modules/tenant"
import { DEVICE_MODULE } from "../../../modules/device"
import { listTenantOrders } from "./orders"
import { tenantInventory } from "./inventory"
import { hasRole, hasScope, vendorScopeIn } from "../authz"
import { draftRevision, getSite, updateDraft } from "../website"
import { changedBy, draftOutcome, effectiveAssistedBy } from "./website"
import { contentView, storefrontContentPatch } from "../storefront-content"
import { assertCurrencyPrecision, moneyInput } from "../money-precision"
import { promotionUsage } from "../promotion-usage"
import { deleteTenantPromotionWorkflow } from "../../../workflows/delete-tenant-promotion"
import { entitlementsOf } from "../business-modules"

/* ---------------- Promotions ---------------- */

defineCapability({
  name: "promotions.list",
  returnsUntrustedContent: true,
  title: "List promotions",
  description: "Lists the selected business's promotions (codes, type, value, status, and the validity window: starts_at, ends_at and schedule_state unscheduled, scheduled, running or ended).",
  action: "read",
  scope: "promotions:read",
  minRole: "viewer",
  tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const ids = await TenantScope.promotionIds(ctx.container, ctx.tenantId!)
    if (!ids.length) return []
    const rows = await ctx.container.resolve(Modules.PROMOTION).listPromotions({ id: ids }, { relations: ["application_method", "campaign"], take: 200 })
    const usage = await promotionUsage(ctx.container, rows.map((p: any) => p.code))
    return rows.map((p: any) => {
      const w = windowOf(p.campaign)
      return { id: p.id, code: p.code, status: p.status, created_at: p.created_at ? new Date(p.created_at).toISOString() : null, type: p.type, value: Number(p.application_method?.value ?? 0), value_type: p.application_method?.type, target: p.application_method?.target_type, starts_at: iso(w.starts_at), ends_at: iso(w.ends_at), schedule_state: scheduleState(w), used: usage.get(p.code) ?? 0 }
    })
  },
})

/** Promotion value as a number: a fixed discount is money in the business currency (exact decimals); a percentage is not money. */
function promotionValue(ctx: any, i: { type: "percentage" | "fixed"; value: number | string }, currency?: string): any {
  if (i.type === "fixed") {
    if (currency !== undefined) return moneyInput(i.value, currency, "value")
    return ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!).then((t: any) => moneyInput(i.value, t.default_currency_code, "value"))
  }
  return currency !== undefined ? Number(i.value) : Promise.resolve(Number(i.value))
}

defineCapability({
  name: "promotions.create",
  title: "Create a promotion code",
  description: "Creates an order-level discount code for the selected business (percentage or fixed amount in the business currency). Created as draft unless activate=true. Creating it active by an AI assistant or integration only creates an approval request for a manager or owner. Supports dry_run.",
  action: "write",
  scope: "promotions:write",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({
    code: z.string().regex(/^[A-Z0-9_-]{3,32}$/).describe("Upper-case code, 3-32 chars"),
    type: z.enum(["percentage", "fixed"]),
    value: z.union([z.number().positive().max(100000), z.string().trim().regex(/^\d{1,6}(\.\d+)?$/)]).describe("A JSON number or an exact decimal string; a fixed value has at most the currency's decimals"),
    activate: z.boolean().default(false),
    starts_at: z.string().max(40).nullable().optional().describe("Optional ISO date-time with offset when the code starts to apply"),
    ends_at: z.string().max(40).nullable().optional().describe("Optional ISO date-time with offset after which the code no longer applies"),
  }).strict()
    .refine((v) => Number(v.value) > 0 && Number(v.value) <= 100000, { message: "The value must be more than zero and at most 100000", path: ["value"] })
    .refine((v) => v.type !== "percentage" || Number(v.value) <= 90, "Percentage promotions are capped at 90%"),
  // An active discount code lowers what customers pay: activating needs approval for API clients (MCP-S-02 review).
  apiClientApproval: { reason: "creating an active promotion", when: (_ctx, i) => i.activate === true },
  preview: async (ctx, i) => {
    // A fixed discount is money in the business currency; a percentage is not.
    const value = await promotionValue(ctx, i)
    const w = assertWindow({ starts_at: parseInstant(i.starts_at, "starts_at"), ends_at: parseInstant(i.ends_at, "ends_at") })
    return { will_create: { code: i.code, type: i.type, value, status: i.activate ? "active" : "draft", starts_at: iso(w.starts_at), ends_at: iso(w.ends_at) } }
  },
  handler: async (ctx, input) => {
    const c = ctx.container
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    const value = promotionValue(null, input, t.default_currency_code)
    // Promotion codes are global in Medusa; prefix with the tenant handle to avoid collisions
    // and to make sure a code can only be redeemed where it was created (see cart guard).
    const code = `${t.handle.toUpperCase().replace(/-/g, "")}-${input.code}`
    const w = assertWindow({ starts_at: parseInstant(input.starts_at, "starts_at"), ends_at: parseInstant(input.ends_at, "ends_at") })
    const { result } = await createPromotionsWorkflow(c).run({
      input: {
        promotionsData: [{
          code,
          type: "standard",
          status: input.activate ? "active" : "draft",
          is_automatic: false,
          // Validity dates live on Medusa's native campaign (one per promotion, identified by the tenant-prefixed code).
          ...(w.starts_at || w.ends_at ? { campaign: { name: code, campaign_identifier: code, starts_at: w.starts_at, ends_at: w.ends_at } } : {}),
          application_method: {
            type: input.type,
            target_type: "order",
            value,
            allocation: "across",
            ...(input.type === "fixed" ? { currency_code: t.default_currency_code } : {}),
          },
        }],
      } as any,
    })
    const link = c.resolve(ContainerRegistrationKeys.LINK)
    await link.create({ foulad_tenant: { foulad_tenant_id: t.id }, [Modules.PROMOTION]: { promotion_id: result[0].id } })
    return { id: result[0].id, code, status: result[0].status, starts_at: iso(w.starts_at), ends_at: iso(w.ends_at) }
  },
})

/** The business's own promotion with its value and window, or 404. */
async function ownPromotion(ctx: any, id: string) {
  if (!(await TenantScope.promotionIds(ctx.container, ctx.tenantId!)).includes(id)) throw new FouladError("not_found", "Promotion not found in this business")
  const [p] = await ctx.container.resolve(Modules.PROMOTION).listPromotions({ id }, { relations: ["application_method", "campaign"], take: 1 })
  if (!p) throw new FouladError("not_found", "Promotion not found in this business")
  return p
}

const UpdateInput = z.object({
  id: z.string(),
  value: z.union([z.number().positive().max(100000), z.string().trim().regex(/^\d{1,6}(\.\d+)?$/)]).optional(),
  starts_at: z.string().max(40).nullable().optional().describe("ISO date-time with offset; null removes the start date"),
  ends_at: z.string().max(40).nullable().optional().describe("ISO date-time with offset; null removes the end date"),
}).strict().refine((v) => v.value !== undefined || v.starts_at !== undefined || v.ends_at !== undefined, "Send value, starts_at or ends_at")

/** What an update would change, decided from the stored promotion; shared by the approval rule, the preview and the handler. */
async function planUpdate(ctx: any, i: z.infer<typeof UpdateInput>, currency?: string) {
  const p = await ownPromotion(ctx, i.id)
  const type = p.application_method?.type as "percentage" | "fixed"
  const beforeValue = Number(p.application_method?.value ?? 0)
  let afterValue = beforeValue
  if (i.value !== undefined) {
    if (type === "percentage") {
      if (Number(i.value) > 90) throw new FouladError("invalid_input", "Percentage promotions are capped at 90%", { reason: "promotion_value_invalid" })
      afterValue = Number(i.value)
    } else {
      const cur = currency ?? (await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)).default_currency_code
      afterValue = moneyInput(i.value, cur, "value") as number
    }
  }
  const before = windowOf(p.campaign)
  const after = {
    starts_at: i.starts_at === undefined ? before.starts_at : parseInstant(i.starts_at, "starts_at"),
    ends_at: i.ends_at === undefined ? before.ends_at : parseInstant(i.ends_at, "ends_at"),
  }
  // An unchanged end date in the past is not re-validated; a new or moved one must be in the future and after the start.
  const endsChanged = i.ends_at !== undefined && iso(after.ends_at) !== iso(before.ends_at)
  assertWindow({ starts_at: after.starts_at, ends_at: endsChanged ? after.ends_at : null })
  if (!endsChanged && after.starts_at && after.ends_at && after.ends_at <= after.starts_at) assertWindow(after)
  return { p, type, beforeValue, afterValue, before, after, widens: widensDiscount({ value: beforeValue, window: before }, { value: afterValue, window: after }) }
}

defineCapability({
  name: "promotions.update",
  title: "Edit a promotion",
  description: "Changes a promotion code's value and/or validity window (starts_at, ends_at: ISO date-time with offset; null removes a date) in the selected business. The code, type and target stay. Percentage values are capped at 90; a fixed value is money in the business currency. Dates are Medusa campaign dates: outside the window the code does not apply at checkout. On an active promotion, an AI assistant or integration that makes the discount larger or longer (higher value, earlier start, later or removed end) only creates an approval request for a manager or owner. Supports dry_run.",
  action: "write", scope: "promotions:write", minRole: "manager", tenantScoped: true,
  input: UpdateInput,
  apiClientApproval: { reason: "making an active promotion larger or longer", when: async (ctx, i) => {
    const plan = await planUpdate(ctx, i)
    return plan.p.status === "active" && plan.widens
  } },
  preview: async (ctx, i) => {
    const plan = await planUpdate(ctx, i)
    return { promotion: { id: i.id, code: plan.p.code, status: plan.p.status }, value: { from: plan.beforeValue, to: plan.afterValue }, window: { from: { starts_at: iso(plan.before.starts_at), ends_at: iso(plan.before.ends_at) }, to: { starts_at: iso(plan.after.starts_at), ends_at: iso(plan.after.ends_at) } } }
  },
  handler: async (ctx, i) => {
    const plan = await planUpdate(ctx, i)
    const c = ctx.container
    const campaignId: string | null = plan.p.campaign?.id ?? plan.p.campaign_id ?? null
    const windowGiven = i.starts_at !== undefined || i.ends_at !== undefined
    let newCampaignId: string | null = null
    if (windowGiven && campaignId) {
      await updateCampaignsWorkflow(c).run({ input: { campaignsData: [{ id: campaignId, starts_at: plan.after.starts_at, ends_at: plan.after.ends_at }] } as any })
    } else if (windowGiven && (plan.after.starts_at || plan.after.ends_at)) {
      const { result } = await createCampaignsWorkflow(c).run({ input: { campaignsData: [{ name: plan.p.code, campaign_identifier: plan.p.code, starts_at: plan.after.starts_at, ends_at: plan.after.ends_at }] } as any })
      newCampaignId = (result as any)[0].id
    }
    if (i.value !== undefined || newCampaignId) {
      try {
        await updatePromotionsWorkflow(c).run({ input: { promotionsData: [{ id: i.id, ...(i.value !== undefined ? { application_method: { value: plan.afterValue } } : {}), ...(newCampaignId ? { campaign_id: newCampaignId } : {}) }] } as any })
      } catch (e) {
        // The campaign created just above is not attached to anything yet: remove it so a failed edit leaves nothing behind.
        if (newCampaignId) await deleteCampaignsWorkflow(c).run({ input: { ids: [newCampaignId] } }).catch(() => undefined)
        throw e
      }
    }
    return { id: i.id, code: plan.p.code, status: plan.p.status, value: plan.afterValue, starts_at: iso(plan.after.starts_at), ends_at: iso(plan.after.ends_at), schedule_state: scheduleState(plan.after) }
  },
})

defineCapability({
  name: "promotions.delete",
  title: "Delete a promotion",
  description: "Deletes a draft or inactive promotion code of the selected business, with its validity campaign. A promotion that is active, or that orders already used (any order carrying the code), is refused (409): set it to inactive instead; its past use stays in promotions.performance. Sensitive: an AI assistant or integration only creates an approval request. Supports dry_run.",
  action: "sensitive", scope: "promotions:write", minRole: "manager", tenantScoped: true,
  input: z.object({ id: z.string() }).strict(),
  approvalBinding: async (ctx, i) => { const p = await ownPromotion(ctx, i.id); return { code: p.code, status: p.status, value: Number(p.application_method?.value ?? 0) } },
  preview: async (ctx, i) => {
    const p = await ownPromotion(ctx, i.id)
    const used = (await promotionUsage(ctx.container, [p.code])).get(p.code) ?? 0
    return { will_delete: { id: p.id, code: p.code, status: p.status, used } }
  },
  handler: async (ctx, i) => {
    const p = await ownPromotion(ctx, i.id)
    if (p.status === "active") throw new FouladError("conflict", "An active promotion cannot be deleted. Set it to inactive first.", { reason: "promotion_active" })
    assertDeletable({ used: (await promotionUsage(ctx.container, [p.code])).get(p.code) ?? 0 })
    // One workflow with compensation (promotion, campaign and tenant link): a failure never leaves a half-deleted promotion.
    await deleteTenantPromotionWorkflow(ctx.container).run({ input: { tenant_id: ctx.tenantId!, promotion_id: i.id, campaign_id: p.campaign?.id ?? null } })
    return { deleted: i.id, code: p.code }
  },
})

defineCapability({
  name: "promotions.set_status",
  title: "Activate or deactivate a promotion",
  description: "Changes a promotion's status (active / inactive / draft) in the selected business. Activating by an AI assistant or integration only creates an approval request for a manager or owner. Supports dry_run.",
  action: "write",
  scope: "promotions:write",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({ id: z.string(), status: z.enum(["active", "inactive", "draft"]) }).strict(),
  // Activating a discount lowers what customers pay: needs approval for API clients (MCP-S-02 review).
  apiClientApproval: { reason: "activating a promotion", when: (_ctx, i) => i.status === "active" },
  // Activation is approved for the discount as it was: its code, value, target and dates.
  approvalBinding: async (ctx, i) => {
    if (i.status !== "active") return undefined
    const p = await ownPromotion(ctx, i.id)
    const m = p.application_method
    return { code: p.code, type: p.type, method: m?.type, value: Number(m?.value ?? 0), currency: m?.currency_code ?? null, target: m?.target_type ?? null, ...windowOf(p.campaign) }
  },
  preview: async (ctx, input) => {
    if (!(await TenantScope.promotionIds(ctx.container, ctx.tenantId!)).includes(input.id)) throw new FouladError("not_found", "Promotion not found in this business")
    const [p] = await ctx.container.resolve(Modules.PROMOTION).listPromotions({ id: input.id }, { relations: ["application_method"], take: 1 })
    return { promotion: { id: input.id, code: p?.code, current_status: p?.status, value: Number(p?.application_method?.value ?? 0), value_type: p?.application_method?.type }, new_status: input.status }
  },
  handler: async (ctx, input) => {
    if (!(await TenantScope.promotionIds(ctx.container, ctx.tenantId!)).includes(input.id)) throw new FouladError("not_found", "Promotion not found in this business")
    await updatePromotionsStatusWorkflow(ctx.container).run({ input: { promotionsData: [{ id: input.id, status: input.status }] } as any })
    return { id: input.id, status: input.status }
  },
})

/* ---------------- Reports ---------------- */

async function salesSummary(ctx: any, from: Date, to: Date) {
  // A business: exact SQL aggregates over the whole period (sales-aggregates.ts), no row cap, never a partial figure.
  if (!ctx.vendorId) return salesSummaryFromDb(ctx, from, to)
  // A vendor seat sees its own order SHARES (amounts from the share, items filtered to its own): that path reads the newest
  // orders of each currency under a cap and DECLARES the result incomplete (null totals, partial_*) when the cap is hit.
  const read = await boundedPeriodOrders(ctx, { from, to, fields: ["id", "created_at", "total", "currency_code", "status", "items.title", "items.quantity", "items.unit_price", "payment_collections.refunded_amount"] })
  return summariseSales(read.rows, from, to, read)
}

const period = z.object({
  from: z.iso.datetime().optional().describe("Defaults to 30 days ago"),
  to: z.iso.datetime().optional().describe("Defaults to now"),
}).strict()
const range = (i: { from?: string; to?: string }) => ({ from: i.from ? new Date(i.from) : new Date(Date.now() - 30 * 864e5), to: i.to ? new Date(i.to) : new Date() })

defineCapability({
  name: "reports.sales_summary",
  vendorAware: true,
  title: "Sales summary",
  description: "Revenue, refunds, net revenue, order count, average order value, daily breakdown and top products for the selected business over a period (default last 30 days). Revenue includes goods later returned only up to the amount refunded on the order, so a refund is subtracted once and an unrefunded return is not counted. Refunds are attributed to the order's date. Amounts are exact decimal strings per currency in `currencies` (BHD has 3 decimals, USD/SAR 2); orders in different currencies are never added together. The legacy single-total fields (revenue, refunded, net_revenue, average_order_value, currency_code, by_day revenue, top_products) are filled only when one currency is present; with several, `mixed_currency` is true and they are null. No exchange-rate conversion is applied. A business is totalled exactly over the whole period in the database, returned-and-refunded goods included (completeness \"complete\"); figures that cannot be exact (a vendor seat past its read cap, orders without totals, returned goods that cannot be valued exactly) come back completeness \"incomplete\" with null money fields and partial_* values: never treat those as totals.",
  action: "read",
  scope: "reports:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: period,
  handler: async (ctx, input) => {
    const { from, to } = range(input)
    return salesSummary(ctx, from, to)
  },
})

defineCapability({
  name: "reports.inventory",
  vendorAware: true,
  title: "Inventory report",
  description: "Stock totals for the selected business. out_of_stock and summary use the business overview's definition: per variant of a published product that tracks inventory, available quantity summed across the business's locations (out = 0, low = 1 to 5). low_stock_variants lists variants at or below the threshold (default 5) with their per-location rows; low_stock keeps the per-location rows at or below the threshold.",
  action: "read",
  scope: "reports:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ low_stock_threshold: z.number().int().min(0).default(5) }).strict(),
  handler: async (ctx, input) => {
    const [rows, summary] = await Promise.all([tenantInventory(ctx), scopedProductIds(ctx).then((ids) => stockAttention(ctx.container, ctx.tenantId!, ids))])
    const variants = inventoryByVariant(rows)
    return {
      variants_tracked: variants.length,
      total_units_stocked: rows.reduce((s, r) => s + r.stocked_quantity, 0),
      total_units_reserved: rows.reduce((s, r) => s + r.reserved_quantity, 0),
      low_stock: rows.filter((r) => r.available_quantity <= input.low_stock_threshold),
      low_stock_variants: variants.filter((v) => v.available_quantity <= input.low_stock_threshold),
      // The overview's definition (catalog-extras stockAttention): per variant, summed across locations, not per location row.
      out_of_stock: summary.out_of_stock,
      summary,
    }
  },
})

/** Businesses compared in one call; more makes the comparison incomplete (`completeness_reason: business_list_cap`). */
const COMPARE_BUSINESS_CAP = 100

defineCapability({
  name: "reports.compare_businesses",
  title: "Compare business performance",
  description: "Compares sales across every business this identity can report on (it silently skips businesses it is not authorized for). Default period: last 30 days. Each business lists exact per-currency figures in `currencies`; a business with several currencies has mixed_currency true and null legacy revenue/average_order_value/currency_code. totals_by_currency groups across businesses by currency; nothing is converted or added across currencies, and businesses are sorted by revenue only when all share one currency (sorted_by says which).",
  action: "read",
  scope: "reports:read",
  minRole: "viewer",
  tenantScoped: false,
  input: period,
  handler: async (ctx, input) => {
    const { from, to } = range(input)
    const svc = ctx.container.resolve(TENANT_MODULE)
    // One more than the cap tells whether the list is whole; businesses beyond the cap make the whole comparison incomplete (never a silent cut).
    const found = await svc.listTenants(ctx.actor.platformAdmin ? {} : { id: Object.keys(ctx.actor.memberships) }, { take: COMPARE_BUSINESS_CAP + 1, order: { id: "ASC" } })
    const listTruncated = found.length > COMPARE_BUSINESS_CAP
    const tenants = found.slice(0, COMPARE_BUSINESS_CAP)
    const out: any[] = []
    for (const t of tenants) {
      if (!hasRole(ctx.actor, t.id, "viewer") || !hasScope(ctx.actor, "reports:read")) continue
      // External AI and API clients see only businesses whose plan includes them (the pipeline gate is per business).
      if (ctx.actor.type === "api_client" && (await entitlementsOf(ctx.container, t.id)).features.ai_integrations !== true) continue
      // Vendor seats only ever see their own share of a marketplace.
      const s = await salesSummary({ ...ctx, tenantId: t.id, vendorId: vendorScopeIn(ctx.actor, t.id) }, from, to)
      out.push(compareRow(t, s))
    }
    const comparable = out.every((b) => !b.mixed_currency && b.completeness !== "incomplete") && out.every((b) => isKnownCurrency(b.currency_code)) && new Set(out.map((b) => currencyKey(b.currency_code))).size <= 1
    const totalsBy = new Map<string, { currency_code: string; businesses: number; orders: number; revenue: Sum; incomplete: boolean }>()
    for (const b of out) for (const c of b.currencies) {
      const k = currencyKey(c.currency_code)
      const a = totalsBy.get(k) ?? { currency_code: c.currency_code, businesses: 0, orders: 0, revenue: new Sum(), incomplete: false }
      a.businesses++; a.orders += c.orders
      // An incomplete business has no revenue figure (null): the total of that currency is then unknown, never a partial sum.
      if (c.partial === true || c.revenue === null) a.incomplete = true; else a.revenue.add(c.revenue)
      totalsBy.set(k, a)
    }
    // Sorting by revenue is only meaningful when every business reports the same single currency; otherwise by orders.
    const sorted = comparable ? out.sort((a, b) => Number(b.revenue) - Number(a.revenue)) : out.sort((a, b) => b.orders - a.orders)
    return {
      period: { from, to }, businesses: sorted, sorted_by: comparable ? "revenue" : "orders",
      totals_by_currency: [...totalsBy.values()].sort((a, b) => currencyKey(a.currency_code).localeCompare(currencyKey(b.currency_code))).map((a) => ({ currency_code: a.currency_code, businesses: a.businesses, orders: a.orders, revenue: a.incomplete || listTruncated ? null : a.revenue.format(a.currency_code), ...(a.incomplete || listTruncated ? { completeness: "incomplete" } : {}) })),
      completeness: (listTruncated ? "incomplete" : "complete") as "complete" | "incomplete",
      truncated: listTruncated,
      ...(listTruncated ? { completeness_reason: "business_list_cap", businesses_listed: COMPARE_BUSINESS_CAP } : {}),
      note: "Revenue is not currency-converted between businesses; totals are per currency and never added across currencies.",
    }
  },
})

/* ---------------- Storefront content ---------------- */

const localized = z.object({ en: z.string().max(500).optional(), ar: z.string().max(500).optional() }).strict()

defineCapability({
  name: "storefront.content.get",
  title: "Get storefront content",
  description: "Returns the selected business's LIVE (published) storefront content (announcement bar, hero texts, SEO description) and theme tokens. The unpublished draft is website.get.",
  action: "read",
  scope: "storefront:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    return { content: t.content ?? {}, theme: t.theme ?? {} }
  },
})

defineCapability({
  name: "storefront.content.update",
  title: "Update storefront content (deprecated: use website.update_draft)",
  description: "DEPRECATED: use website.update_draft. Kept for compatibility, with the same input and response plus draft fields. It no longer writes the live storefront: the announcement, hero title/subtitle, SEO description and theme colours (hex only) go into the website DRAFT through the same validation as website.update_draft (schema, content safety, colour contrast 4.5:1), and go live only when the draft is published (website.publish, a person approves). Supports dry_run.",
  action: "write",
  scope: "storefront:write",
  minRole: "manager",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({
    announcement: localized.optional(),
    hero_title: localized.optional(),
    hero_subtitle: localized.optional(),
    seo_description: localized.optional(),
    theme_tokens: ThemeTokens.optional(),
  }).strict(),
  preview: async (ctx, input) => {
    const site = await getSite(ctx.container, ctx.tenantId!)
    const patch = storefrontContentPatch(site.draft, input)
    const v = await draftOutcome(ctx, { patch })
    return { before: { content: contentView(site.draft), theme_colors: site.draft?.branding?.colors }, change: input, ...v, draft_patch_keys: Object.keys(patch), applies_to: "draft" }
  },
  handler: async (ctx, input) => {
    const site = await getSite(ctx.container, ctx.tenantId!)
    const patch = storefrontContentPatch(site.draft, input)
    const v = await draftOutcome(ctx, { patch, if_revision: draftRevision(site.draft) })
    if (!v.valid) throw new FouladError("invalid_input", "The website change did not pass validation", { reason: "draft_validation_failed", issues: v.issues, warnings: v.warnings })
    const assisted = effectiveAssistedBy(ctx.actor)
    const r = await updateDraft(ctx.container, ctx.tenantId!, v.normalized_patch as Record<string, unknown>, undefined, draftRevision(site.draft), { ...changedBy(ctx), ...(assisted ? { assisted_by: assisted } : {}) })
    const d: any = r.site.draft
    return { content: contentView(d), theme_colors: d?.branding?.colors, applies_to: "draft", published: false, draft_revision: r.revision, warnings: v.warnings, note: "Saved to the website draft. It goes live when the draft is published (website.publish)." }
  },
})

/* ---------------- Devices (read + remote config only) ---------------- */

defineCapability({
  name: "devices.list",
  returnsUntrustedContent: true,
  title: "List physical devices",
  description: "Lists the selected business's vending machines / kiosks with status, last-seen time and latest telemetry. Agents can read device state but can never actuate hardware.",
  action: "read",
  scope: "operations:read",
  minRole: "viewer",
  tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const rows = await ctx.container.resolve(DEVICE_MODULE).listDevices({ tenant_id: ctx.tenantId! }, { take: 200 })
    return rows.map((d: any) => ({ id: d.id, code: d.code, name: d.name, kind: d.kind, status: d.status, last_seen_at: d.last_seen_at, telemetry: d.telemetry, stock_location_id: d.stock_location_id, config: d.config }))
  },
})

defineCapability({
  name: "devices.vends.list",
  returnsUntrustedContent: true,
  title: "List vending transactions",
  description: "Lists recent vending transactions (paid, dispensed, failed, refund requested) for the business's devices. order_id and order_display_id (the order's reference number) exist once the terminal approves payment; a vend that never reached that has none, and order_reference_reason says why (not_paid_yet, cancelled_before_payment, or order_not_found for a paid vend whose order cannot be found in this business). A paid vend whose order id was never stored is recovered through its cart.",
  action: "read",
  scope: "orders:read",
  minRole: "viewer",
  tenantScoped: true,
  input: z.object({ status: z.enum(["created", "paid", "dispensed", "dispense_failed", "refund_requested", "refunded", "cancelled"]).optional(), limit: z.number().int().min(1).max(100).default(20) }).strict(),
  handler: async (ctx, input) => {
    const rows = await ctx.container.resolve(DEVICE_MODULE).listVendTransactions({ tenant_id: ctx.tenantId!, ...(input.status ? { status: input.status } : {}) }, { take: input.limit, order: { created_at: "DESC" } })
    // A paid vend whose order_id was never stored (the write after order creation was lost) is recovered through the cart's order link.
    const lost = rows.filter((v: any) => !v.order_id && v.cart_id && VEND_AFTER_PAYMENT.has(v.status))
    const recovered = new Map<string, string>()
    if (lost.length) {
      const { data } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order_cart", fields: ["order_id", "cart_id"], filters: { cart_id: lost.map((v: any) => v.cart_id) } })
      for (const v of lost) { const l = (data as any[]).find((x) => x.cart_id === v.cart_id); if (l?.order_id) recovered.set(v.id, l.order_id) }
    }
    const orderIds = [...new Set([...rows.map((v: any) => v.order_id).filter(Boolean), ...recovered.values()])]
    // Tenant-scoped (listTenantOrders): an order of another business is never read, whether stored or found through a cart link.
    const orders = orderIds.length ? (await listTenantOrders(ctx, { id: orderIds }, orderIds.length, 0, ["id", "display_id"])).rows : []
    const displayIds = new Map(orders.map((o: any) => [o.id, o.display_id]))
    return rows.map((v: any) => {
      const rec = recovered.get(v.id)
      const orderId = v.order_id ?? (rec && displayIds.has(rec) ? rec : null)
      return { id: v.id, device_id: v.device_id, status: v.status, order_id: orderId, order_display_id: displayIds.get(orderId) ?? null, order_reference_reason: vendOrderReason(v.status, displayIds.has(orderId)), amount: v.amount ? Number(v.amount) : null, currency_code: v.currency_code, failure_reason: v.failure_reason, created_at: v.created_at }
    })
  },
})

defineCapability({
  name: "devices.config.update",
  title: "Update device business configuration",
  description: "Updates non-safety business configuration of a device (display message, maintenance mode). Hardware control, dispensing and safety interlocks are NOT accessible. Supports dry_run.",
  action: "write",
  scope: "inventory:write",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({
    device_id: z.string(),
    display_message: localized.optional(),
    maintenance_mode: z.boolean().optional(),
  }).strict(),
  handler: async (ctx, input) => {
    const svc = ctx.container.resolve(DEVICE_MODULE)
    const [d] = await svc.listDevices({ id: input.device_id, tenant_id: ctx.tenantId! }, { take: 1 })
    if (!d) throw new FouladError("not_found", "Device not found in this business")
    const updated = await svc.updateDevices({
      id: d.id,
      config: { ...(d.config ?? {}), ...(input.display_message ? { display_message: input.display_message } : {}) },
      ...(input.maintenance_mode !== undefined ? { status: input.maintenance_mode ? "maintenance" : "active" } : {}),
    })
    return { id: updated.id, status: updated.status, config: updated.config }
  },
})
