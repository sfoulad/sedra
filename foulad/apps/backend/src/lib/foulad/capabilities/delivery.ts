import { z } from "zod"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createShippingOptionsWorkflow, deleteShippingOptionsWorkflow, updateShippingOptionsWorkflow } from "@medusajs/medusa/core-flows"
import { defineCapability } from "../registry"
import { TenantScope } from "../scope"
import { FouladError } from "../errors"
import { ensurePlatformBase } from "../provision"
import { TENANT_MODULE } from "../../../modules/tenant"
import { assertPriceUnchangedSinceRequest } from "../price-approval"
import { MAX_CURRENCY_DECIMALS, assertChangedCurrencyPrecision, assertCurrencyPrecision, hasAtMostDecimals } from "../money-precision"

/**
 * Delivery options and pickup points a business offers at checkout (Medusa shipping options on the business's
 * own fulfillment set). Amounts are in the business currency (major units, BHD has 3 decimals). A pickup point
 * is a pickup option with an address; stock still ships from the business's stock location, so checkout and
 * inventory are unchanged. Disabled options are kept but hidden from checkout.
 */
const Amount = z.number().min(0).max(1000).refine((n) => hasAtMostDecimals(n, MAX_CURRENCY_DECIMALS), `At most ${MAX_CURRENCY_DECIMALS} decimals`)
export const assertFeePrecision = (amount: number | undefined, currency: string) => assertCurrencyPrecision(amount, currency, "amount")
const Text = (max: number) => z.string().trim().min(1).max(max)
const Pickup = z.object({
  name: Text(80),
  address: Text(200),
  city: Text(60).optional(),
  hours: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(30).optional(),
  map_url: z.string().url().max(300).refine((u) => /^https:\/\//.test(u), "Use an https link").optional(),
}).strict()

const OPTION_FIELDS = ["id", "name", "price_type", "data", "service_zone_id", "type.label", "type.code", "type.description", "rules.id", "rules.attribute", "rules.value", "prices.amount", "prices.currency_code", "prices.price_rules.attribute"]

async function zonesOf(ctx: any) {
  const locIds = await TenantScope.stockLocationIds(ctx.container, ctx.tenantId!)
  if (!locIds.length) return []
  const { data } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: "stock_location",
    fields: ["id", "name", "metadata", "fulfillment_sets.id", "fulfillment_sets.type", "fulfillment_sets.service_zones.id", "fulfillment_sets.service_zones.shipping_options.id"],
    filters: { id: locIds },
  })
  const out: { location_id: string; service_zone_id: string; option_ids: string[]; vending: boolean }[] = []
  for (const l of data as any[]) for (const fs of l.fulfillment_sets ?? []) for (const z of fs.service_zones ?? []) out.push({ location_id: l.id, service_zone_id: z.id, option_ids: (z.shipping_options ?? []).map((o: any) => o.id), vending: l.metadata?.kind === "vending_machine" })
  return out
}

/**
 * `tenant`: the tenant row when the caller already loaded it in this request (avoids reading it again).
 * `opts.shopper`: the list shoppers see (storefront product pages and checkout). It leaves out each vending machine's
 * own option ("Vend at …"): only that machine's sales channel may use it (delivery-option-guard), so offering it to a
 * web shopper only ends in "no longer available". Merchant lists keep it, so the machine stays manageable.
 */
export async function listOptions(ctx: any, tenant?: any, opts: { shopper?: boolean } = {}) {
  const all = await zonesOf(ctx)
  // An option counts as the machine's if ANY location carrying it is a vending machine (same rule as the guard).
  const vend = new Set(all.filter((z) => z.vending).flatMap((z) => z.option_ids))
  const ids = [...new Set(all.flatMap((z) => z.option_ids))].filter((id) => !(opts.shopper && vend.has(id)))
  if (!ids.length) return []
  const { data } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "shipping_option", fields: OPTION_FIELDS, filters: { id: ids } })
  const t = tenant && tenant.id === ctx.tenantId ? tenant : await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId)
  const cur = t.default_currency_code ?? "bhd"
  return (data as any[])
    .filter((o) => !(o.rules ?? []).some((r: any) => r.attribute === "is_return" && String(r.value) === "true"))
    .map((o) => view(o, cur))
}

function view(o: any, currency: string) {
  const price = (o.prices ?? []).find((p: any) => p.currency_code === currency && !(p.price_rules ?? []).length) ?? (o.prices ?? [])[0]
  const enabled = (o.rules ?? []).some((r: any) => r.attribute === "enabled_in_store" && String(r.value) === "true")
  const pickup = o.data?.pickup ?? null
  return {
    id: o.id,
    kind: pickup || /-pickup(-|$)/.test(o.type?.code ?? "") ? "pickup" : "delivery",
    name: o.name,
    name_ar: o.data?.name_ar ?? null,
    description: o.type?.description ?? null,
    amount: price ? Number(price.amount) : null,
    // The currency of the amount shown: the business currency, or the fallback price's own currency when the option has no business-currency price.
    currency_code: price?.currency_code ?? currency,
    enabled,
    pickup,
  }
}

async function optionOfTenant(ctx: any, id: string) {
  const zones = await zonesOf(ctx)
  if (!zones.some((z) => z.option_ids.includes(id))) throw new FouladError("not_found", "Delivery option not found in this business")
  const { data } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "shipping_option", fields: OPTION_FIELDS, filters: { id } })
  // The business's return option is not a delivery option: rewriting its rules here would turn it into one.
  if ((data[0] as any)?.rules?.some((r: any) => r.attribute === "is_return" && String(r.value) === "true")) throw new FouladError("not_found", "Delivery option not found in this business")
  return data[0] as any
}

/**
 * Create-then-swap guard (MCP-S-02 review): hiding a paid option while a cheaper one stays visible lowers what
 * customers pay, so for API clients it needs approval. Hiding the cheapest option, or a free one, does not.
 */
async function hidingLeavesCheaper(ctx: any, id: string) {
  const me = (await listOptions(ctx)).find((o) => o.id === id)
  if (!me) throw new FouladError("not_found", "Delivery option not found in this business")
  if (!me.enabled || !(Number(me.amount) > 0)) return false
  // Compared with what shoppers can pick: a vending machine's own free option is not a cheaper web choice.
  // Amounts are only compared within one currency: an option priced in another currency is never "cheaper".
  const sameCurrency = (o: { currency_code: string }) => String(o.currency_code).toLowerCase() === String(me.currency_code).toLowerCase()
  return (await listOptions(ctx, undefined, { shopper: true })).some((o) => o.id !== id && o.enabled && sameCurrency(o) && Number(o.amount ?? 0) < Number(me.amount))
}

const rulesFor = (enabled: boolean) => [
  { attribute: "enabled_in_store", value: enabled ? "true" : "false", operator: "eq" },
  { attribute: "is_return", value: "false", operator: "eq" },
]

async function pricesFor(ctx: any, amount: number) {
  const { region } = await ensurePlatformBase(ctx.container)
  const cur = (await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId)).default_currency_code ?? "bhd"
  return [{ currency_code: cur, amount }, { region_id: region.id, amount }]
}

defineCapability({
  name: "delivery.options.list",
  title: "List delivery options",
  description: "Lists the selected business's delivery options and pickup points with their fees (business currency) and whether checkout offers them.",
  action: "read",
  scope: "inventory:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({}).strict(),
  handler: async (ctx) => ({ options: await listOptions(ctx) }),
})

defineCapability({
  name: "delivery.options.create",
  title: "Add a delivery option or pickup point",
  description: "Adds a delivery option (flat fee) or a pickup point (with address, usually free) to the selected business's checkout. Added enabled by an AI assistant or integration, it only creates an approval request for a manager or owner (add it with enabled=false to prepare it). Supports dry_run.",
  action: "write",
  scope: "inventory:write",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({
    kind: z.enum(["delivery", "pickup"]),
    name: Text(80),
    name_ar: Text(80).optional(),
    description: z.string().trim().max(200).optional(),
    amount: Amount.default(0),
    enabled: z.boolean().default(true),
    pickup: Pickup.optional().describe("Required for kind=pickup"),
  }).strict(),
  // An enabled option is a new fee customers can pick at once (create-then-swap, MCP-S-02 review). Disabled ones stay free.
  apiClientApproval: { reason: "adding an enabled delivery option", when: (_ctx, i) => i.enabled === true },
  preview: async (ctx, i) => {
    assertFeePrecision(i.amount, (await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId)).default_currency_code ?? "bhd")
    return { will_create: { kind: i.kind, name: i.name, amount: i.amount, enabled: i.enabled, pickup: i.pickup ?? null } }
  },
  handler: async (ctx, i) => {
    if (i.kind === "pickup" && !i.pickup) throw new FouladError("invalid_input", "A pickup point needs its address (pickup.name and pickup.address)")
    if (i.kind === "delivery" && i.pickup) throw new FouladError("invalid_input", "Only pickup points take an address")
    // Never a vending machine's own zone: an option there would be hidden from shoppers.
    const zone = (await zonesOf(ctx)).find((z) => !z.vending)
    if (!zone) throw new FouladError("conflict", "This business has no delivery zone")
    if (zone.option_ids.length >= 30) throw new FouladError("invalid_input", "A business can have at most 30 delivery options")
    const { shippingProfile } = await ensurePlatformBase(ctx.container)
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId)
    assertFeePrecision(i.amount, t.default_currency_code ?? "bhd")
    const code = `${t.handle}-${i.kind}-${Date.now().toString(36)}`
    const { result } = await createShippingOptionsWorkflow(ctx.container).run({
      input: [{
        name: i.name,
        price_type: "flat",
        provider_id: "manual_manual",
        service_zone_id: zone.service_zone_id,
        shipping_profile_id: shippingProfile.id,
        type: { label: i.name, description: i.description ?? (i.pickup ? [i.pickup.address, i.pickup.hours].filter(Boolean).join(" · ") : ""), code },
        data: { ...(i.name_ar ? { name_ar: i.name_ar } : {}), ...(i.pickup ? { pickup: i.pickup } : {}) },
        prices: await pricesFor(ctx, i.amount),
        rules: rulesFor(i.enabled),
      }] as any,
    })
    return { option: view(await optionOfTenant(ctx, result[0].id), t.default_currency_code ?? "bhd") }
  },
})

defineCapability({
  name: "delivery.options.update",
  title: "Change a delivery option",
  description: "Changes the name, description, fee, pickup address or availability (enabled) of a delivery option of the selected business. By an AI assistant or integration, a fee change, enabling an option, or disabling a paid option while a cheaper one stays enabled only creates an approval request: nothing changes until a manager or owner approves it in the Sedra app. Supports dry_run.",
  action: "write",
  scope: "inventory:write",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({
    id: z.string(),
    name: Text(80).optional(),
    name_ar: Text(80).nullable().optional(),
    description: z.string().trim().max(200).optional(),
    amount: Amount.optional(),
    enabled: z.boolean().optional(),
    pickup: Pickup.optional(),
  }).strict(),
  // The delivery fee is a price customers pay: changing it needs approval for API clients (MCP-S-02).
  apiClientApproval: { reason: "fee changes, enabling an option, or hiding a paid option while a cheaper one stays", when: async (ctx, i) => {
    if (i.amount !== undefined) return true
    if (i.enabled === undefined) return false
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId)
    const cur = view(await optionOfTenant(ctx, i.id), t.default_currency_code ?? "bhd")
    if (i.enabled && !cur.enabled) return true
    return !i.enabled && cur.enabled && (await hidingLeavesCheaper(ctx, i.id))
  } },
  // The option as it was when the person was asked (fee, name, availability).
  approvalBinding: async (ctx, i) => {
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId)
    const { amount, ...content } = view(await optionOfTenant(ctx, i.id), t.default_currency_code ?? "bhd")
    // A fee change carries its own check (price_changed); otherwise the fee is part of what was reviewed.
    return i.amount === undefined ? { ...content, amount } : content
  },
  preview: async (ctx, i) => {
    const o = await optionOfTenant(ctx, i.id)
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId)
    const cur = view(o, t.default_currency_code ?? "bhd")
    assertChangedCurrencyPrecision(i.amount, cur.amount, t.default_currency_code ?? "bhd")
    return {
      option_id: o.id, current: { name: o.name, amount: cur.amount, enabled: cur.enabled }, changes: Object.fromEntries(Object.entries(i).filter(([k]) => k !== "id")),
      ...(i.amount !== undefined ? { fee: { currency_code: cur.currency_code, old_amount: cur.amount, new_amount: i.amount }, price_check: { currency_code: cur.currency_code, amount: cur.amount } } : {}),
    }
  },
  handler: async (ctx, i) => {
    const o = await optionOfTenant(ctx, i.id)
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId)
    const cur = view(o, t.default_currency_code ?? "bhd")
    assertChangedCurrencyPrecision(i.amount, cur.amount, t.default_currency_code ?? "bhd")
    if (i.amount !== undefined) await assertPriceUnchangedSinceRequest(ctx, "delivery.options.update", { currency_code: cur.currency_code, amount: cur.amount })
    if (i.pickup && cur.kind !== "pickup") throw new FouladError("invalid_input", "Only pickup points take an address")
    const data = { ...(o.data ?? {}) }
    if (i.name_ar !== undefined) { if (i.name_ar) data.name_ar = i.name_ar; else delete data.name_ar }
    if (i.pickup) data.pickup = i.pickup
    const name = i.name ?? o.name
    await updateShippingOptionsWorkflow(ctx.container).run({
      input: [{
        id: o.id,
        name,
        data,
        type: { label: name, code: o.type?.code ?? `${t.handle}-${cur.kind}`, description: i.description ?? (i.pickup ? [i.pickup.address, i.pickup.hours].filter(Boolean).join(" · ") : o.type?.description ?? "") },
        ...(i.enabled !== undefined ? { rules: rulesFor(i.enabled) } : {}),
        ...(i.amount !== undefined ? { prices: await pricesFor(ctx, i.amount) } : {}),
      }] as any,
    })
    return { option: view(await optionOfTenant(ctx, o.id), t.default_currency_code ?? "bhd") }
  },
})

defineCapability({
  name: "delivery.options.delete",
  title: "Remove a delivery option",
  description: "Removes a delivery option or pickup point from the selected business's checkout. Past orders keep their delivery details. To hide it temporarily, set enabled=false instead. Removing a paid option while a cheaper one stays enabled, by an AI assistant or integration, only creates an approval request. Supports dry_run.",
  action: "write",
  scope: "inventory:write",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({ id: z.string() }).strict(),
  apiClientApproval: { reason: "removing a paid option while a cheaper one stays", when: (ctx, i) => hidingLeavesCheaper(ctx, i.id) },
  approvalBinding: async (ctx, i) => ({ name: (await optionOfTenant(ctx, i.id)).name }),
  preview: async (ctx, i) => ({ will_remove: (await optionOfTenant(ctx, i.id)).name }),
  handler: async (ctx, i) => {
    const o = await optionOfTenant(ctx, i.id)
    // Options shoppers can use: a vending machine's own option does not keep the website able to take orders.
    const remaining = (await listOptions(ctx, undefined, { shopper: true })).filter((x) => x.id !== o.id && x.enabled)
    if (!remaining.length) throw new FouladError("conflict", "Keep at least one enabled delivery option, or the website cannot take orders")
    await deleteShippingOptionsWorkflow(ctx.container).run({ input: { ids: [o.id] } })
    return { removed: o.id }
  },
})
