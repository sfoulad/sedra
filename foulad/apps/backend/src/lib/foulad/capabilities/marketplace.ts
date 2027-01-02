import { testActivityHiddenFrom } from "../qa-visibility"
import { inventoryByVariant } from "../inventory-by-variant"
import { z } from "zod"
import { Modules } from "@medusajs/framework/utils"
import { briefingFigures, briefingWindow, nullPayoutMoney, payoutLinesFromGroups, vendorSalesFromGroups } from "../currency-reports"
import { memberPermissions } from "../permissions"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { roleIn } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { isOnlyOwnerOfKind, withTenantOwnerLock } from "../tenant-owner-lock"
import { MARKETPLACE_MODULE } from "../../../modules/marketplace"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { generateInviteCode } from "../invites"
import { maskEmail } from "../redact"
import { vendorProductIds } from "../scope"
import { listTenantOrders } from "./orders"
import { boundedPeriodOrders } from "../report-reads"
import { briefingWindowFromDb, payoutGroupsFromDb, topUnitsFromDb, vendorSalesGroupsFromDb } from "../sales-aggregates"
import { tenantInventory } from "./inventory"
import { salesByChannel, decideParticipation, PARTICIPATION_APPROVAL_CAPABILITY } from "../participation"
import { assertWithinLimit, staffUsage } from "../business-modules"
import { assertQaActorMayAct } from "../qa-scope"

const period = z.object({ from: z.iso.datetime().optional(), to: z.iso.datetime().optional() }).strict()
/** Vendors listed by `marketplace.vendors.list` (more is declared with `list_truncated`). */
const VENDOR_LIST_CAP = 500
const range = (i: { from?: string; to?: string }) => ({ from: i.from ? new Date(i.from) : new Date(Date.now() - 30 * 864e5), to: i.to ? new Date(i.to) : new Date() })

async function assertMarketplace(ctx: any) {
  const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId)
  if (t.mode !== "marketplace") throw new FouladError("conflict", "This business is not a marketplace")
  return t
}

async function vendorOfTenant(ctx: any, vendorId: string) {
  const [v] = await ctx.container.resolve(MARKETPLACE_MODULE).listVendors({ id: vendorId, tenant_id: ctx.tenantId }, { take: 1 })
  if (!v) throw new FouladError("not_found", "Vendor not found in this marketplace")
  return v
}

/* ---------------- Marketplace operator ---------------- */

defineCapability({
  name: "marketplace.vendors.list",
  title: "List marketplace vendors",
  description: "Lists the vendors selling in this marketplace with status, commission rate, product count and sales in the last 30 days.",
  action: "read",
  scope: "catalog:read",
  minRole: "manager",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ status: z.enum(["active", "suspended"]).optional() }).strict(),
  handler: async (ctx, input) => {
    await assertMarketplace(ctx)
    const mk = ctx.container.resolve(MARKETPLACE_MODULE)
    const vendors = await mk.listVendors({ tenant_id: ctx.tenantId!, ...(input.status ? { status: input.status } : {}) }, { take: VENDOR_LIST_CAP + 1, order: { name: "ASC" } })
    // More vendors than the list holds: say so on every row (the figures of each listed vendor are exact; the LIST is not whole).
    const listTruncated = vendors.length > VENDOR_LIST_CAP
    if (listTruncated) vendors.length = VENDOR_LIST_CAP
    const since = new Date(Date.now() - 30 * 864e5)
    // Exact SQL groups over every share of the period (no row cap): per vendor and currency.
    const groups = await vendorSalesGroupsFromDb(ctx, since)
    return Promise.all(vendors.map(async (v: any) => {
      const mine = groups.filter((g) => g.vendor_id === v.id)
      return {
        id: v.id, handle: v.handle, name: v.name, name_ar: v.name_ar, status: v.status, commission_rate: v.commission_rate,
        products: (await vendorProductIds(ctx.container, v.id)).length,
        ...vendorSalesFromGroups(mine),
        orders_30d: mine.reduce((n, g) => n + g.orders, 0),
        ...(listTruncated ? { list_truncated: true, list_cap: VENDOR_LIST_CAP } : {}),
      }
    }))
  },
})

/**
 * Admitting a business that applied to the marketplace, from the Approvals list. Every application files one approval
 * request on the marketplace (participation.ts fileParticipationApproval); approving it runs this as the approving
 * person (an operator manager or a platform administrator), rejecting it rejects the application. People only.
 */
defineCapability({
  name: PARTICIPATION_APPROVAL_CAPABILITY,
  title: "Admit a business to the marketplace (approval)",
  description: "Admits a business that applied to sell in this marketplace. Its published products are then listed automatically. Decided by a person in the Sedra app.",
  action: "sensitive",
  scope: "catalog:write",
  minRole: "manager",
  tenantScoped: true,
  humanOnly: true,
  humanApproval: true,
  mcpExempt: "Marketplace operator decisions (admitting, suspending, moderating sellers) are made by people in the Sedra app.",
  input: z.object({ participation_id: z.string().min(1).max(64), commission_rate: z.number().min(0).max(50).optional() }).strict(),
  preview: async (ctx, input) => {
    const p = await participationOfMarketplace(ctx, input.participation_id)
    const [m] = await ctx.container.resolve(TENANT_MODULE).listTenants({ id: p.merchant_tenant_id }, { take: 1 })
    return { participation_id: p.id, business: m ? { id: m.id, handle: m.handle, name: m.name } : null, status: p.status, commission_rate: input.commission_rate ?? p.commission_rate ?? 10 }
  },
  handler: async (ctx, input) => {
    await assertMarketplace(ctx)
    const p = await participationOfMarketplace(ctx, input.participation_id)
    const r = await decideParticipation(ctx.container, ctx.actor, p.id, { approve: true, commission_rate: input.commission_rate ?? (p.commission_rate != null ? Number(p.commission_rate) : undefined) })
    return { participation_id: r.id, status: r.status, vendor_id: r.vendor_id, commission_rate: r.commission_rate }
  },
  onReject: async (container, approver, input, reason) => {
    const [p] = await container.resolve(MARKETPLACE_MODULE).listMarketplaceParticipations({ id: input.participation_id }, { take: 1 })
    // Already decided or withdrawn some other way: nothing left to reject.
    if (!p || p.status !== "pending") return
    try {
      await decideParticipation(container, approver, p.id, { approve: false, ...(reason ? { note: reason } : {}) })
    } catch (e) {
      // A concurrent run of this hook decided it between the read above and the write: the goal state is reached, so it is done.
      const [again] = await container.resolve(MARKETPLACE_MODULE).listMarketplaceParticipations({ id: input.participation_id }, { take: 1 })
      if (again?.status !== "rejected") throw e
    }
  },
})

async function participationOfMarketplace(ctx: any, id: string) {
  const [p] = await ctx.container.resolve(MARKETPLACE_MODULE).listMarketplaceParticipations({ id, marketplace_tenant_id: ctx.tenantId }, { take: 1 })
  if (!p) throw new FouladError("not_found", "Application not found in this marketplace")
  return p
}

defineCapability({
  name: "marketplace.vendors.set_status",
  title: "Suspend or reactivate a vendor",
  description: "Suspends a vendor (its products stay listed only if you also unpublish them) or reactivates it. Suspended vendors cannot make changes. An assistant's call only creates an approval request.",
  action: "write",
  scope: "catalog:write",
  minRole: "manager",
  tenantScoped: true,
  inputAliases: { status_reason: "reason" },
  input: z.object({ vendor_id: z.string(), status: z.enum(["active", "suspended"]), reason: z.string().max(300).optional() }).strict(),
  apiClientApproval: { reason: "suspending or reactivating a vendor", when: () => true },
  // The reason is shown to the person who decides; it stays with the approval request (the vendor record has no field for it).
  preview: async (ctx, input) => {
    await assertMarketplace(ctx)
    const v = await vendorOfTenant(ctx, input.vendor_id)
    return { vendor_id: v.id, name: v.name ?? null, from: v.status, to: input.status, ...(input.reason ? { reason: input.reason } : {}) }
  },
  handler: async (ctx, input) => {
    await assertMarketplace(ctx)
    await vendorOfTenant(ctx, input.vendor_id)
    const v = await ctx.container.resolve(MARKETPLACE_MODULE).updateVendors({ id: input.vendor_id, status: input.status })
    return { id: v.id, status: v.status }
  },
})

defineCapability({
  name: "marketplace.vendors.set_commission",
  title: "Change a vendor's commission (approval required)",
  description: "Changes the commission percentage the marketplace keeps from a vendor's sales. Applies to new orders. Sensitive: requires human approval.",
  action: "sensitive",
  scope: "payments:sensitive",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({ vendor_id: z.string(), commission_rate: z.number().min(0).max(50) }).strict(),
  preview: async (ctx, input) => {
    const v = await vendorOfTenant(ctx, input.vendor_id)
    return { vendor: v.name, current_rate: v.commission_rate, new_rate: input.commission_rate }
  },
  approvalBinding: async (ctx, input) => { const v = await vendorOfTenant(ctx, input.vendor_id); return { name: v.name, current_rate: Number(v.commission_rate) } },
  handler: async (ctx, input) => {
    await vendorOfTenant(ctx, input.vendor_id)
    const v = await ctx.container.resolve(MARKETPLACE_MODULE).updateVendors({ id: input.vendor_id, commission_rate: input.commission_rate })
    return { id: v.id, commission_rate: v.commission_rate }
  },
})

defineCapability({
  name: "marketplace.vendor_orders.list",
  returnsUntrustedContent: true,
  title: "List vendor order shares",
  description: "Per-vendor shares of marketplace orders (items, subtotal, commission, payout, status). Vendors see only their own; operators can filter by vendor.",
  action: "read",
  scope: "orders:read",
  minRole: "viewer",
  tenantScoped: true,
  vendorAware: true,
  input: z.object({ vendor_id: z.string().optional(), status: z.enum(["open", "fulfilled", "canceled"]).optional(), limit: z.number().int().min(1).max(100).default(25) }).strict(),
  handler: async (ctx, input) => {
    const vendorId = ctx.vendorId ?? input.vendor_id
    const rows = await ctx.container.resolve(MARKETPLACE_MODULE).listVendorOrders(
      { tenant_id: ctx.tenantId!, ...(vendorId ? { vendor_id: vendorId } : {}), ...(input.status ? { status: input.status } : {}) },
      { take: input.limit, order: { created_at: "DESC" } }
    )
    return rows.map((r: any) => ({ id: r.id, order_id: r.order_id, vendor_id: r.vendor_id, items: (r.item_ids as any[]).length, currency_code: r.currency_code, subtotal: Number(r.subtotal), commission: Number(r.commission), payout: Number(r.payout), status: r.status, created_at: r.created_at }))
  },
})

defineCapability({
  name: "marketplace.payouts.summary",
  title: "Vendor payout summary",
  description: "Totals per vendor for a period: sales, marketplace commission and amount owed to the vendor (fulfilled orders only count as payable). Vendors see only their own line.",
  action: "read",
  scope: "reports:read",
  minRole: "viewer",
  tenantScoped: true,
  vendorAware: true,
  input: period,
  handler: async (ctx, input) => {
    const { from, to } = range(input)
    const mk = ctx.container.resolve(MARKETPLACE_MODULE)
    const groups = await payoutGroupsFromDb(ctx, { from, to })
    const invalid = groups.reduce((n, g) => n + (g.invalid ?? 0), 0)
    const built = payoutLinesFromGroups(groups)
    // An unreadable share amount is left out of the sums, so the report is incomplete: null money, read figures only in partial_*.
    const { lines, totals_by_currency } = invalid ? nullPayoutMoney(built.lines, built.totals_by_currency) : built
    const vendors = lines.length ? await mk.listVendors({ id: lines.map((l) => l.vendor_id) }) : []
    return {
      period: { from, to },
      vendors: lines.map((b) => ({ ...b, name: vendors.find((v: any) => v.id === b.vendor_id)?.name })),
      totals_by_currency,
      completeness: (invalid ? "incomplete" : "complete") as "complete" | "incomplete",
      truncated: invalid > 0,
      ...(invalid ? { completeness_reason: "invalid_amounts", invalid_amounts: invalid } : {}),
      note: "Payouts are not transferred automatically; settle them from your payment provider.",
    }
  },
})

/* ---------------- Team (human-only) ---------------- */

defineCapability({
  name: "team.members.list",
  title: "List team members",
  description: "People with access to this business (or to your vendor seat), with their roles.",
  action: "read",
  scope: "platform:read",
  minRole: "owner",
  tenantScoped: true,
  vendorAware: true,
  humanOnly: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const members = await ctx.container.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: ctx.tenantId!, actor_type: "user" }, { take: 500 })
    const visible = members.filter((m: any) => (ctx.vendorId ? m.vendor_id === ctx.vendorId : true))
    const users = visible.length ? await ctx.container.resolve(Modules.USER).listUsers({ id: visible.map((m: any) => m.actor_id) }) : []
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    return visible.map((m: any) => {
      const u = users.find((x: any) => x.id === m.actor_id)
      return { member_id: m.id, user_id: m.actor_id, name: [u?.first_name, u?.last_name].filter(Boolean).join(" ") || null, email: u?.email ?? null, role: m.role, vendor_id: m.vendor_id, you: m.actor_id === ctx.actor.id, permissions: m.vendor_id ? {} : memberPermissions(t, m.actor_id, m.role) }
    })
  },
})

defineCapability({
  name: "team.invitations.create",
  title: "Invite a team member",
  description: "Creates a 7-day invitation. The person signs in to the Sedra app with Apple or Google and is admitted automatically if the email matches, or by entering the invite code. Vendor owners can only invite into their own vendor.",
  action: "write",
  scope: "platform:write",
  minRole: "owner",
  tenantScoped: true,
  vendorAware: true,
  humanOnly: true,
  input: z.object({
    email: z.email().optional(),
    role: z.enum(["viewer", "operator", "manager", "owner"]),
    vendor_id: z.string().optional().describe("Marketplace operators: invite into a vendor seat"),
  }).strict(),
  handler: async (ctx, input) => {
    let vendorId = ctx.vendorId
    if (!vendorId && input.vendor_id) vendorId = (await vendorOfTenant(ctx, input.vendor_id)).id
    if (ctx.vendorId && input.vendor_id && input.vendor_id !== ctx.vendorId) throw new FouladError("forbidden", "You can only invite into your own vendor")
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    // QA scope (qa-scope.ts): a QA session or test identity invites only into a QA business.
    await assertQaActorMayAct(ctx.container, ctx.actor, t, "invitations.create")
    // Plan limit (limits.staff): business team members plus pending invitations. Vendor seats belong to vendors.
    if (!vendorId) { const u = await staffUsage(ctx.container, t.id); await assertWithinLimit(ctx.container, t.id, "staff", u.members + u.pending) }
    const { code, hash } = generateInviteCode()
    const inv = await ctx.container.resolve(APP_ACCESS_MODULE).createInvitations({
      code_hash: hash, email: input.email?.toLowerCase() ?? null, tenant_id: t.id, vendor_id: vendorId, role: input.role,
      expires_at: new Date(Date.now() + 7 * 864e5), invited_by: ctx.actor.id,
    })
    // A signed-in invitee picks this up on their next /me or session refresh, not after the "none" cache expires.
    await require("../app-auth").forgetNoPendingInvitations(ctx.container, inv.email)
    return {
      invitation_id: inv.id, code, expires_at: inv.expires_at, business: t.name, role: input.role, vendor_id: vendorId,
      share_text: { en: `You're invited to ${t.name} on Sedra. Open the Sedra app, sign in with Apple or Google and enter code ${code}.`, ar: `تمت دعوتك إلى ${t.name} على سيدرا. افتح تطبيق سيدرا وسجّل الدخول عبر Apple أو Google ثم أدخل الرمز ${code}.` },
    }
  },
})

defineCapability({
  name: "team.invitations.list",
  title: "List invitations",
  description: "Pending and past invitations for this business (or your vendor).",
  action: "read",
  scope: "platform:read",
  minRole: "owner",
  tenantScoped: true,
  vendorAware: true,
  humanOnly: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const rows = await ctx.container.resolve(APP_ACCESS_MODULE).listInvitations({ tenant_id: ctx.tenantId!, ...(ctx.vendorId ? { vendor_id: ctx.vendorId } : {}) }, { take: 200, order: { created_at: "DESC" } })
    return rows.map((i: any) => ({ id: i.id, email: maskEmail(i.email), role: i.role, vendor_id: i.vendor_id, status: i.status, expires_at: i.expires_at, accepted_at: i.accepted_at }))
  },
})

defineCapability({
  name: "team.invitations.revoke",
  title: "Revoke an invitation",
  description: "Cancels a pending invitation so its code no longer works.",
  action: "write",
  scope: "platform:write",
  minRole: "owner",
  tenantScoped: true,
  vendorAware: true,
  humanOnly: true,
  input: z.object({ invitation_id: z.string() }).strict(),
  handler: async (ctx, input) => {
    const svc = ctx.container.resolve(APP_ACCESS_MODULE)
    const [inv] = await svc.listInvitations({ id: input.invitation_id, tenant_id: ctx.tenantId!, ...(ctx.vendorId ? { vendor_id: ctx.vendorId } : {}) }, { take: 1 })
    if (!inv) throw new FouladError("not_found", "Invitation not found")
    if (inv.status !== "pending") throw new FouladError("conflict", `Invitation is ${inv.status}`)
    await svc.updateInvitations({ id: inv.id, status: "revoked" })
    return { id: inv.id, status: "revoked" }
  },
})

defineCapability({
  name: "team.members.remove",
  title: "Remove a team member",
  description: "Removes a person's access to this business (or to your vendor seat). You cannot remove yourself.",
  action: "write",
  scope: "platform:write",
  minRole: "owner",
  tenantScoped: true,
  vendorAware: true,
  humanOnly: true,
  input: z.object({ member_id: z.string() }).strict(),
  handler: async (ctx, input) => {
    const svc = ctx.container.resolve(TENANT_MODULE)
    // The last-owner check and the removal run under the per-business owner lock (tenant-owner-lock.ts): the member is read inside it.
    const m = await withTenantOwnerLock(ctx.container, [ctx.tenantId!], async () => {
      const [m] = await svc.listTenantMembers({ id: input.member_id, tenant_id: ctx.tenantId!, actor_type: "user" }, { take: 1 })
      if (!m || (ctx.vendorId && m.vendor_id !== ctx.vendorId)) throw new FouladError("not_found", "Member not found")
      if (m.actor_id === ctx.actor.id) throw new FouladError("conflict", "You cannot remove yourself")
      if (await isOnlyOwnerOfKind(svc, m, ctx.container)) throw new FouladError("conflict", "The last owner cannot be removed. Make someone else an owner first.", { reason: "last_owner" })
      await svc.deleteTenantMembers(m.id)
      return m
    })
    // AI connections this person authorized for the business stop with their access.
    const { revokeConnectionsAuthorizedBy } = require("../ai-connections")
    const ai = await revokeConnectionsAuthorizedBy(ctx.container, ctx.tenantId!, m.actor_id, "member_removed", ctx.actor)
    return { removed: m.id, ai_connections_disconnected: ai.revoked.length + ai.detached.length }
  },
})

defineCapability({
  name: "team.members.set_role",
  title: "Change a team member's role",
  description: "Changes a person's role in this business (or in your vendor seat): viewer, operator, manager or owner. Owners only. You cannot change your own role, and the last owner cannot be demoted.",
  action: "write",
  scope: "platform:write",
  minRole: "owner",
  tenantScoped: true,
  vendorAware: true,
  humanOnly: true,
  input: z.object({ member_id: z.string(), role: z.enum(["viewer", "operator", "manager", "owner"]) }).strict(),
  handler: async (ctx, input) => {
    const svc = ctx.container.resolve(TENANT_MODULE)
    // The last-owner check and the role change run under the per-business owner lock (tenant-owner-lock.ts): the member is read inside it.
    const done = await withTenantOwnerLock(ctx.container, [ctx.tenantId!], async () => {
      const [m] = await svc.listTenantMembers({ id: input.member_id, tenant_id: ctx.tenantId!, actor_type: "user" }, { take: 1 })
      if (!m || (ctx.vendorId && m.vendor_id !== ctx.vendorId)) throw new FouladError("not_found", "Member not found")
      if (m.actor_id === ctx.actor.id) throw new FouladError("conflict", "You cannot change your own role")
      if (m.role === input.role) return { unchanged: m }
      if (await isOnlyOwnerOfKind(svc, m, ctx.container)) throw new FouladError("conflict", "The last owner cannot be demoted. Make someone else an owner first.", { reason: "last_owner" })
      const previousRole = m.role
      await svc.updateTenantMembers({ id: m.id, role: input.role })
      return { m, previousRole }
    })
    if ("unchanged" in done) return { member_id: done.unchanged.id, role: done.unchanged.role, changed: false }
    const { m, previousRole } = done
    // Only owners may connect AI assistants: a former owner's connections for this business stop.
    const { losesAuthorizerRight, revokeConnectionsAuthorizedBy } = require("../ai-connections")
    const ai = losesAuthorizerRight(previousRole, { role: input.role }) ? await revokeConnectionsAuthorizedBy(ctx.container, ctx.tenantId!, m.actor_id, "owner_role_removed", ctx.actor) : { revoked: [], detached: [] }
    return { member_id: m.id, role: input.role, previous_role: previousRole, changed: true, ai_connections_disconnected: ai.revoked.length + ai.detached.length }
  },
})

/* ---------------- Daily briefing ---------------- */

defineCapability({
  name: "reports.daily_briefing",
  title: "Daily business briefing",
  description: "One-call morning summary: today and yesterday vs the same days last week, orders waiting to be fulfilled, low-stock items (one per variant, available summed across locations) and pending approvals. Times use Asia/Bahrain.",
  action: "read",
  scope: "reports:read",
  minRole: "viewer",
  tenantScoped: true,
  vendorAware: true,
  returnsUntrustedContent: true,
  input: z.object({ low_stock_threshold: z.number().int().min(0).default(5) }).strict(),
  handler: async (ctx, input) => {
    const BH = 3 * 3600e3 // UTC+3, no DST
    const dayStart = (offsetDays: number) => { const n = new Date(Date.now() + BH); n.setUTCHours(0, 0, 0, 0); return new Date(n.getTime() - BH - offsetDays * 864e5) }
    const sum = async (from: Date, to: Date) => {
      // A business: exact SQL aggregates over the whole window. A vendor seat reads the newest shares under a cap and is declared incomplete when it is hit.
      if (!ctx.vendorId) return briefingWindowFromDb(ctx, from, to)
      const read = await boundedPeriodOrders(ctx, { from, to, exclusiveTo: true, fields: ["id", "total", "currency_code", "status", "items.title", "items.quantity", "items.unit_price"] })
      const ok = read.rows.filter((o: any) => o.status !== "canceled")
      return { ...briefingWindow(ok), truncated: read.truncated }
    }
    // One window at a time: each is a transaction holding a pooled connection, and the pool is small and shared with the storefront API.
    const today = await sum(dayStart(0), new Date())
    const yesterday = await sum(dayStart(1), dayStart(0))
    const todayLw = await sum(dayStart(7), new Date(Date.now() - 7 * 864e5))
    const yesterdayLw = await sum(dayStart(8), dayStart(7))
    const { rows: open } = await listTenantOrders(ctx, {}, 200, 0, ["id", "display_id", "status", "fulfillment_status", "created_at"])
    const toFulfill = open.filter((o: any) => o.status !== "canceled" && ["not_fulfilled", "partially_fulfilled"].includes(o.fulfillment_status))
    // One entry per variant, available summed across the business's locations (as reports.inventory): per-location rows listed a variant twice.
    const inv = inventoryByVariant(await tenantInventory(ctx)).filter((v) => v.available_quantity <= input.low_stock_threshold).sort((a, b) => a.available_quantity - b.available_quantity)
    const gov = ctx.container.resolve("foulad_agent_governance")
    const pending = (await testActivityHiddenFrom(ctx.container, ctx.actor, ctx.tenantId)) ? 0 : (await gov.listAndCountApprovalRequests({ tenant_id: ctx.tenantId!, status: "pending", ...(ctx.vendorId ? { vendor_id: ctx.vendorId } : {}) }, { take: 1 }))[1]
    // Best sellers of yesterday: SQL for a business (whole window); from the read shares for a vendor seat.
    const top: Record<string, number> = {}
    if (!ctx.vendorId) for (const r of await topUnitsFromDb(ctx, dayStart(1), dayStart(0))) top[r.title] = r.units
    else for (const o of yesterday.rows) for (const i of o.items ?? []) top[i.title] = (top[i.title] ?? 0) + Number(i.quantity)
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    const fig = briefingFigures({ today, yesterday, todayLw, yesterdayLw }, t.default_currency_code)
    return {
      business: t.name, scope: ctx.vendorId ? "vendor" : "business", your_role: roleIn(ctx.actor, t.id),
      currency_code: fig.currency_code, mixed_currency: fig.mixed_currency, completeness: fig.completeness,
      today: fig.today,
      yesterday: { ...fig.yesterday, top_products: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([title, units]) => ({ title, units })) },
      to_fulfill: { count: toFulfill.length, oldest: toFulfill.slice(-3).map((o: any) => ({ id: o.id, display_id: o.display_id, created_at: o.created_at })) },
      low_stock: inv.slice(0, 10).map((r: any) => ({ variant_id: r.variant_id, product: r.product, variant: r.variant, sku: r.sku, available: r.available_quantity })),
      pending_approvals: pending,
      // Compatibility name: true exactly when the figures are incomplete (see completeness).
      truncated: fig.completeness === "incomplete",
    }
  },
})

defineCapability({
  name: "reports.sales_by_channel",
  returnsUntrustedContent: true,
  title: "Sales by selling channel",
  description: "Sales of the selected business split by its own channels (website, machines), each marketplace it sells in (order shares, commission, amount payable to the business) and bookings by channel. Decimal amounts. Marketplace payouts are reported, not transferred.",
  action: "read",
  scope: "reports:read",
  minRole: "viewer",
  tenantScoped: true,
  input: z.object({ from: z.iso.datetime().optional(), to: z.iso.datetime().optional() }).strict(),
  handler: async (ctx, i) => {
    const to = i.to ? new Date(i.to) : new Date()
    const from = i.from ? new Date(i.from) : new Date(to.getTime() - 30 * 864e5)
    if (to.getTime() - from.getTime() > 366 * 864e5) throw new FouladError("invalid_input", "Period can be at most 366 days")
    return salesByChannel(ctx.container, ctx.tenantId!, from, to)
  },
})
