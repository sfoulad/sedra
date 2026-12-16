import { Modules } from "@medusajs/framework/utils"
import { parseFilters, salesReport } from "./reporting"
import { currencyDecimals } from "./money-precision"
import { TenantScope, scopedProductIds } from "./scope"
import { vendorScopeIn } from "./authz"
import { findOrderIds } from "./order-queries"
import { listTenantOrders } from "./capabilities/orders"
import { stockAttention } from "./catalog-extras"
import { BOOKING_MODULE } from "../../modules/booking"
import { MARKETPLACE_MODULE } from "../../modules/marketplace"
import { WEBSITE_MODULE } from "../../modules/website"
import { BILLING_MODULE } from "../../modules/billing"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"


/**
 * Merchant dashboard (Sedra app Dashboard tab and AI reports.business_overview): today and period sales per currency
 * (never summed across currencies), counts, and what needs attention. Merchant sales only; never Sedra revenue.
 * environment defaults to production (sandbox orders excluded).
 */
export async function buildDashboard(c: any, actor: any, t: any, q: Record<string, any> = {}) {
  const ctx = { actor }
  const tz = q.timezone ?? t.timezone ?? "Asia/Bahrain"
  const env = q.environment === "sandbox" ? "sandbox" : "production"
  const vendorId = vendorScopeIn(actor, t.id)
  const octx = { container: c, tenantId: t.id, vendorId, actor: actor }
  const f = await parseFilters(c, { ...q, tenant: undefined, timezone: tz, environment: env }, t.id)
  // "Today" in the business timezone.
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
  const offsetMs = new Date(new Date().toLocaleString("en-US", { timeZone: tz })).getTime() - new Date(new Date().toLocaleString("en-US", { timeZone: "UTC" })).getTime()
  const todayStart = new Date(new Date(`${parts}T00:00:00Z`).getTime() - offsetMs)
  const ft = await parseFilters(c, { tenant: undefined, timezone: tz, environment: env, from: todayStart.toISOString(), to: new Date(Math.max(Date.now(), todayStart.getTime() + 1000)).toISOString() }, t.id)
  const [period, today] = vendorId ? [null, null] : await Promise.all([salesReport(c, f, { breakdowns: false }), salesReport(c, ft, { breakdowns: false })])
  const withAov = (rows: any[]) => rows.map((r) => ({ ...r, average_order_value: r.orders_count + r.reservations_count ? (Number(r.total_sales) / (r.orders_count + r.reservations_count)).toFixed(currencyDecimals(r.currency_code)) : null }))

  // Attention: open orders (production unless environment=sandbox), stock, bookings, marketplace, domains, billing.
  const open = await findOrderIds(octx, { status: "pending", environment: env }, 300, 0)
  let unfulfilled = 0, unpaid = 0
  const awaitingOffline: string[] = []
  for (let i = 0; i < open.ids.length; i += 100) {
    const { rows } = await listTenantOrders(octx, { id: open.ids.slice(i, i + 100) }, 100, 0, ["id", "payment_status", "fulfillment_status", "payment_collections.payments.provider_id"])
    for (const o of rows) {
      // Offline methods (cash on delivery, bank transfer, …): money still to be recorded by the team.
      const offline = (o.payment_collections ?? []).some((pc: any) => (pc.payments ?? []).some((p: any) => p.provider_id === "pp_offline_sedra"))
      if (offline && ["authorized", "partially_captured", "partially_authorized", "not_paid", "awaiting"].includes(o.payment_status)) awaitingOffline.push(o.id)
      if (["not_fulfilled", "partially_fulfilled"].includes(o.fulfillment_status)) unfulfilled++
      if (["not_paid", "awaiting", "authorized", "partially_authorized", "requires_action"].includes(o.payment_status)) unpaid++
    }
  }
  const productIds = await scopedProductIds(octx)
  const { low_stock: low, out_of_stock: out } = await stockAttention(c, t.id, productIds)
  const soon = new Date(Date.now() + 864e5)
  const bookings = vendorId ? [] : await c.resolve(BOOKING_MODULE).listBookings({ tenant_id: t.id, status: ["confirmed", "pending_confirmation"], starts_at: { $gte: new Date(), $lt: soon } }, { take: 200 }).catch(() => [])
  const mk = c.resolve(MARKETPLACE_MODULE)
  const myApps = vendorId ? [] : await mk.listMarketplaceParticipations({ merchant_tenant_id: t.id, status: "pending" }, { take: 50 }).catch(() => [])
  const toDecide = vendorId || t.mode !== "marketplace" ? [] : await mk.listMarketplaceParticipations({ marketplace_tenant_id: t.id, status: "pending" }, { take: 50 }).catch(() => [])
  const domains = vendorId ? [] : await c.resolve(WEBSITE_MODULE).listDomains({ tenant_id: t.id, status: ["pending_verification", "failed"] }, { take: 20 }).catch(() => [])
  const [account] = vendorId ? [] : await c.resolve(BILLING_MODULE).listBillingAccounts({ tenant_id: t.id }, { take: 1 }).catch(() => [])
  const attention = [
    unfulfilled && { kind: "unfulfilled_orders", count: unfulfilled, severity: "high", target: { type: "orders", filter: { status: "pending", fulfillment_status: "not_fulfilled" } } },
    unpaid && { kind: "pending_payments", count: unpaid, severity: "medium", target: { type: "orders", filter: { status: "pending", payment_status: "not_paid" } } },
    !vendorId && awaitingOffline.length && { kind: "awaiting_offline_payment", count: awaitingOffline.length, severity: "medium", target: { type: "orders", ids: awaitingOffline.slice(0, 50), filter: { status: "pending" } } },
    out && { kind: "out_of_stock", count: out, severity: "high", target: { type: "products", filter: { stock: "out_of_stock" } } },
    low && { kind: "low_stock", count: low, severity: "medium", target: { type: "products", filter: { stock: "low_stock" } } },
    bookings.length && { kind: "upcoming_bookings", count: bookings.length, severity: "info", target: { type: "bookings", id: null } },
    (myApps.length + toDecide.length) && { kind: "marketplace_application", count: myApps.length + toDecide.length, severity: toDecide.length ? "medium" : "info", target: { type: "participations", id: (toDecide[0] ?? myApps[0])?.id ?? null } },
    domains.length && { kind: "domain_issue", count: domains.length, severity: domains.some((d: any) => d.status === "failed") ? "high" : "medium", target: { type: "domain", id: domains[0].id } },
    account && ["past_due", "suspended"].includes(account.status) && { kind: "subscription_issue", count: 1, severity: "high", target: { type: "billing", id: account.id } },
  ].filter(Boolean)
  const customers = vendorId ? null : (await TenantScope.customerIds(c, t.id)).length
  return {
    tenant_id: t.id, environment: env, is_sedra_revenue: false, timezone: tz,
    today: today ? { from: ft.from.toISOString(), by_currency: withAov(today.summary.by_currency) } : null,
    period: period ? { from: f.from.toISOString(), to: f.to.toISOString(), by_currency: withAov(period.summary.by_currency) } : null,
    counts: { customers, products: productIds.length, open_orders: open.count, upcoming_bookings: bookings.length },
    attention,
  }
}
