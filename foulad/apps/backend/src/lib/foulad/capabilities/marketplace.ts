import { isGenuineOwner, otherOwners, withOwnershipLock } from "../ownership"
import { testActivityHiddenFrom } from "../qa-visibility"
import { z } from "zod"
import { Modules } from "@medusajs/framework/utils"
import { memberPermissions } from "../permissions"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { roleIn } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { MARKETPLACE_MODULE } from "../../../modules/marketplace"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { generateInviteCode } from "../invites"
import { maskEmail } from "../redact"
import { vendorProductIds } from "../scope"
import { listTenantOrders } from "./orders"
import { tenantInventory } from "./inventory"
import { salesByChannel, decideParticipation, PARTICIPATION_APPROVAL_CAPABILITY } from "../participation"
import { assertWithinLimit, staffUsage } from "../business-modules"
import { assertQaActorMayAct } from "../qa-scope"

const r3 = (n: number) => Math.round(n * 1000) / 1000
const period = z.object({ from: z.iso.datetime().optional(), to: z.iso.datetime().optional() }).strict()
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
    const vendors = await mk.listVendors({ tenant_id: ctx.tenantId!, ...(input.status ? { status: input.status } : {}) }, { take: 500, order: { name: "ASC" } })
    const since = new Date(Date.now() - 30 * 864e5)
    const orders = await mk.listVendorOrders({ tenant_id: ctx.tenantId!, created_at: { $gte: since } }, { take: 10000 })
    return Promise.all(vendors.map(async (v: any) => {
      const mine = orders.filter((o: any) => o.vendor_id === v.id && o.status !== "canceled")
      return {
        id: v.id, handle: v.handle, name: v.name, name_ar: v.name_ar, status: v.status, commission_rate: v.commission_rate,
        products: (await vendorProductIds(ctx.container, v.id)).length,
        sales_30d: r3(mine.reduce((s: number, o: any) => s + Number(o.subtotal), 0)),
        orders_30d: mine.length,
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
  description: "Suspends a vendor (its products stay listed only if you also unpublish them) or reactivates it. Suspended vendors cannot make changes.",
  action: "write",
  scope: "catalog:write",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({ vendor_id: z.string(), status: z.enum(["active", "suspended"]), reason: z.string().max(300).optional() }).strict(),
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
  handler: async (ctx, input) => {
    await vendorOfTenant(ctx, input.vendor_id)
    const v = await ctx.container.resolve(MARKETPLACE_MODULE).updateVendors({ id: input.vendor_id, commission_rate: input.commission_rate })
    return { id: v.id, commission_rate: v.commission_rate }
  },
})

defineCapability({
  name: "marketplace.vendor_orders.list",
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
    const rows = await mk.listVendorOrders({ tenant_id: ctx.tenantId!, ...(ctx.vendorId ? { vendor_id: ctx.vendorId } : {}), created_at: { $gte: from, $lte: to } }, { take: 10000 })
    const by: Record<string, any> = {}
    for (const r of rows as any[]) {
      if (r.status === "canceled") continue
      by[r.vendor_id] ??= { vendor_id: r.vendor_id, currency_code: r.currency_code, sales: 0, commission: 0, payable: 0, pending: 0, orders: 0 }
      const b = by[r.vendor_id]
      b.orders++
      b.sales += Number(r.subtotal)
      b.commission += Number(r.commission)
      if (r.status === "fulfilled") b.payable += Number(r.payout)
      else b.pending += Number(r.payout)
    }
    const vendors = Object.keys(by).length ? await mk.listVendors({ id: Object.keys(by) }) : []
    return {
      period: { from, to },
      vendors: Object.values(by).map((b: any) => ({ ...b, name: vendors.find((v: any) => v.id === b.vendor_id)?.name, sales: r3(b.sales), commission: r3(b.commission), payable: r3(b.payable), pending: r3(b.pending) })),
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
  scope: "platform:read",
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
  scope: "platform:read",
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
  scope: "platform:read",
  minRole: "owner",
  tenantScoped: true,
  vendorAware: true,
  humanOnly: true,
  input: z.object({ member_id: z.string() }).strict(),
  handler: async (ctx, input) => {
    // Under the ownership lock: the owner count and the change are one step (lib/foulad/ownership.ts).
    return withOwnershipLock(ctx.container, [ctx.tenantId!], async () => {
      const svc = ctx.container.resolve(TENANT_MODULE)
      const [m] = await svc.listTenantMembers({ id: input.member_id, tenant_id: ctx.tenantId!, actor_type: "user" }, { take: 1 })
      if (!m || (ctx.vendorId && m.vendor_id !== ctx.vendorId)) throw new FouladError("not_found", "Member not found")
      if (m.actor_id === ctx.actor.id) throw new FouladError("conflict", "You cannot remove yourself")
      if (isGenuineOwner(m) && !(await otherOwners(ctx.container, ctx.tenantId!, m.actor_id)).length) throw new FouladError("conflict", "A business must keep at least one owner. Make someone else an owner first.", { reason: "last_owner" })
      await svc.deleteTenantMembers(m.id)
      // AI connections this person authorized for the business stop with their access.
      const { revokeConnectionsAuthorizedBy } = require("../ai-connections")
      const ai = await revokeConnectionsAuthorizedBy(ctx.container, ctx.tenantId!, m.actor_id, "member_removed", ctx.actor)
      return { removed: m.id, ai_connections_disconnected: ai.revoked.length + ai.detached.length }
    })
  },
})

defineCapability({
  name: "team.members.set_role",
  title: "Change a team member's role",
  description: "Changes a person's role in this business (or in your vendor seat): viewer, operator, manager or owner. Owners only. You cannot change your own role, and the last owner cannot be demoted.",
  action: "write",
  scope: "platform:read",
  minRole: "owner",
  tenantScoped: true,
  vendorAware: true,
  humanOnly: true,
  input: z.object({ member_id: z.string(), role: z.enum(["viewer", "operator", "manager", "owner"]) }).strict(),
  handler: async (ctx, input) => {
    // Under the ownership lock: the owner count and the change are one step (lib/foulad/ownership.ts).
    return withOwnershipLock(ctx.container, [ctx.tenantId!], async () => {
      const svc = ctx.container.resolve(TENANT_MODULE)
      const [m] = await svc.listTenantMembers({ id: input.member_id, tenant_id: ctx.tenantId!, actor_type: "user" }, { take: 1 })
      if (!m || (ctx.vendorId && m.vendor_id !== ctx.vendorId)) throw new FouladError("not_found", "Member not found")
      if (m.actor_id === ctx.actor.id) throw new FouladError("conflict", "You cannot change your own role")
      if (m.role === input.role) return { member_id: m.id, role: m.role, changed: false }
      if (m.role === "owner") {
        // Vendor seats have their own last owner, counted per vendor; a business owner is counted apart from them.
        const others = m.vendor_id
          ? (await svc.listTenantMembers({ tenant_id: ctx.tenantId!, actor_type: "user", role: "owner" }, { take: 500 })).filter((x: any) => x.vendor_id === m.vendor_id && x.id !== m.id)
          : await otherOwners(ctx.container, ctx.tenantId!, m.actor_id)
        if (!others.length) throw new FouladError("conflict", "The last owner cannot be demoted. Make someone else an owner first.", { reason: "last_owner" })
      }
      const previousRole = m.role
      await svc.updateTenantMembers({ id: m.id, role: input.role })
      // Only owners may connect AI assistants: a former owner's connections for this business stop.
      const { losesAuthorizerRight, revokeConnectionsAuthorizedBy } = require("../ai-connections")
      const ai = losesAuthorizerRight(previousRole, { role: input.role }) ? await revokeConnectionsAuthorizedBy(ctx.container, ctx.tenantId!, m.actor_id, "owner_role_removed", ctx.actor) : { revoked: [], detached: [] }
      return { member_id: m.id, role: input.role, previous_role: previousRole, changed: true, ai_connections_disconnected: ai.revoked.length + ai.detached.length }
    })
  },
})

/* ---------------- Daily briefing ---------------- */

defineCapability({
  name: "reports.daily_briefing",
  title: "Daily business briefing",
  description: "One-call morning summary: today and yesterday vs the same days last week, orders waiting to be fulfilled, low-stock items and pending approvals. Times use Asia/Bahrain.",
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
      const { rows } = await listTenantOrders(ctx, { created_at: { $gte: from.toISOString(), $lt: to.toISOString() } }, 1000, 0, ["id", "total", "status", "items.title", "items.quantity", "items.unit_price"])
      const ok = rows.filter((o: any) => o.status !== "canceled")
      return { orders: ok.length, revenue: r3(ok.reduce((s: number, o: any) => s + Number(o.total), 0)), rows: ok }
    }
    const [today, yesterday, todayLw, yesterdayLw] = await Promise.all([
      sum(dayStart(0), new Date()), sum(dayStart(1), dayStart(0)),
      sum(dayStart(7), new Date(Date.now() - 7 * 864e5)), sum(dayStart(8), dayStart(7)),
    ])
    const { rows: open } = await listTenantOrders(ctx, {}, 200, 0, ["id", "display_id", "status", "fulfillment_status", "created_at"])
    const toFulfill = open.filter((o: any) => o.status !== "canceled" && ["not_fulfilled", "partially_fulfilled"].includes(o.fulfillment_status))
    const inv = await tenantInventory(ctx, { low_stock_threshold: input.low_stock_threshold })
    const gov = ctx.container.resolve("foulad_agent_governance")
    const pending = (await testActivityHiddenFrom(ctx.container, ctx.actor, ctx.tenantId)) ? 0 : (await gov.listAndCountApprovalRequests({ tenant_id: ctx.tenantId!, status: "pending", ...(ctx.vendorId ? { vendor_id: ctx.vendorId } : {}) }, { take: 1 }))[1]
    const top: Record<string, number> = {}
    for (const o of yesterday.rows) for (const i of o.items ?? []) top[i.title] = (top[i.title] ?? 0) + Number(i.quantity)
    const pct = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 100) : null)
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    return {
      business: t.name, scope: ctx.vendorId ? "vendor" : "business", currency_code: t.default_currency_code, your_role: roleIn(ctx.actor, t.id),
      today: { orders: today.orders, revenue: today.revenue, vs_last_week_pct: pct(today.revenue, todayLw.revenue) },
      yesterday: { orders: yesterday.orders, revenue: yesterday.revenue, vs_last_week_pct: pct(yesterday.revenue, yesterdayLw.revenue), top_products: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([title, units]) => ({ title, units })) },
      to_fulfill: { count: toFulfill.length, oldest: toFulfill.slice(-3).map((o: any) => ({ id: o.id, display_id: o.display_id, created_at: o.created_at })) },
      low_stock: inv.slice(0, 10).map((r: any) => ({ product: r.product, variant: r.variant, sku: r.sku, available: r.available_quantity })),
      pending_approvals: pending,
    }
  },
})

defineCapability({
  name: "reports.sales_by_channel",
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
