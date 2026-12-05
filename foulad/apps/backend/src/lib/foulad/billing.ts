import { testBusinessSql } from "./test-business"
import { ContainerRegistrationKeys, MathBN } from "@medusajs/framework/utils"
import { BILLING_MODULE } from "../../modules/billing"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { fmtMoney } from "./booking/engine"

/**
 * Sedra PLATFORM billing: what a business owes Sedra for its plan. Strictly separate from merchant
 * commerce payments (customer money) and from marketplace commission. Runs in SANDBOX mode: invoices are
 * generated and can be marked paid by a platform administrator, but nothing charges a card or account.
 * Live billing needs an approved billing provider and explicit owner authorization.
 */
type C = any
const svc = (c: C) => c.resolve(BILLING_MODULE)
const MONEY = /^\d{1,9}(\.\d{1,3})?$/
export const BILLING_MODE = "sandbox" as const

/** The business's pinned plan version (plans.ts): the one source for entitlements and invoices. */
async function planFor(c: C, tenant: any) {
  return require("./plans").resolvePlan(c, tenant)
}

/** prices: { "<currency>": { "monthly": "15.000", "yearly": "150.000" } } — configuration, may be empty. */
export function priceOf(plan: any, cycle: "monthly" | "yearly", currency: string): string | null {
  const v = plan?.prices?.[currency.toLowerCase()]?.[cycle]
  if (v === undefined || v === null) return null
  const s = String(v)
  if (!MONEY.test(s)) return null
  return fmtMoney(s, currency)
}

export async function ensureAccount(c: C, tenantId: string) {
  const [a] = await svc(c).listBillingAccounts({ tenant_id: tenantId }, { take: 1 })
  if (a) return a
  const tenant = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const plan = await planFor(c, tenant)
  return svc(c).createBillingAccounts({
    tenant_id: tenantId, plan_code: plan?.code ?? "none", cycle: "monthly", currency_code: "bhd", mode: BILLING_MODE,
    status: priceOf(plan, "monthly", "bhd") ? "trialing" : "complimentary",
  })
}

const invoiceView = (i: any) => ({
  id: i.id, number: i.number, period: i.period, status: i.status, mode: i.mode, currency_code: i.currency_code, lines: i.lines,
  subtotal: i.subtotal, tax: i.tax, total: i.total, issued_at: i.issued_at, due_at: i.due_at, paid_at: i.paid_at,
  payment_method: i.payment_method, voided_at: i.voided_at, created_at: i.created_at,
})

export async function billingOverview(c: C, tenantId: string) {
  const a = await ensureAccount(c, tenantId)
  const tenant = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const plan = await planFor(c, tenant)
  if (plan && a.plan_code !== plan.code) await svc(c).updateBillingAccounts({ id: a.id, plan_code: plan.code })
  const invoices = await svc(c).listBillingInvoices({ tenant_id: tenantId, status: { $ne: "draft" } }, { take: 12, order: { created_at: "DESC" } })
  return {
    description: "Your Sedra subscription. Separate from your customers' payments. Sandbox: nothing is charged.",
    account: { id: a.id, status: a.status, mode: a.mode, cycle: a.cycle, currency_code: a.currency_code, billing_email: a.billing_email, trial_ends_at: a.trial_ends_at, current_period_start: a.current_period_start, current_period_end: a.current_period_end },
    plan: plan ? { code: plan.code, version: plan.version, name: plan.name, description: plan.description, price: priceOf(plan, a.cycle, a.currency_code), cycle: a.cycle, currency_code: a.currency_code } : null,
    invoices: invoices.map(invoiceView),
  }
}

export async function getInvoice(c: C, tenantId: string | null, id: string) {
  const [i] = await svc(c).listBillingInvoices(tenantId ? { id, tenant_id: tenantId } : { id }, { take: 1 })
  if (!i || (tenantId && i.status === "draft")) throw new FouladError("not_found", "Invoice not found")
  return invoiceView(i)
}

export async function updateAccount(c: C, tenantId: string, b: { plan_code?: string; cycle?: "monthly" | "yearly"; status?: string; billing_email?: string | null; trial_ends_at?: string | null; note?: string | null; currency_code?: string }) {
  const a = await ensureAccount(c, tenantId)
  // One writer for the plan (plans.ts assignPlan): settings get code and version, the account's copy follows.
  if (b.plan_code) await require("./plans").assignPlan(c, tenantId, b.plan_code)
  const { trial_ends_at, plan_code: _plan, ...rest } = b
  const lifecycle = b.status && b.status !== a.status
    ? { ...(b.status === "cancelled" ? { cancelled_at: new Date() } : {}), ...(b.status === "active" ? { activated_at: a.activated_at ?? new Date(), cancelled_at: null } : {}) }
    : {}
  return svc(c).updateBillingAccounts({ id: a.id, ...rest, ...lifecycle, ...(trial_ends_at !== undefined ? { trial_ends_at: trial_ends_at ? new Date(trial_ends_at) : null } : {}) })
}

export async function listAccounts(c: C) {
  const tenants = await c.resolve(TENANT_MODULE).listTenants({}, { take: 1000, select: ["id", "handle", "name", "settings"] })
  const accounts = await svc(c).listBillingAccounts({}, { take: 1000 })
  const missing = tenants.filter((t: any) => !accounts.some((a: any) => a.tenant_id === t.id))
  for (const t of missing) accounts.push(await ensureAccount(c, t.id))
  return accounts.map((a: any) => {
    const t = tenants.find((x: any) => x.id === a.tenant_id)
    return { ...a, handle: t?.handle, name: t?.name, plan_code: t?.settings?.plan_code ?? a.plan_code }
  })
}

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/
const periodBounds = (p: string, cycle: string) => {
  const [y, m] = p.split("-").map(Number)
  const start = new Date(Date.UTC(y, m - 1, 1))
  const end = cycle === "yearly" ? new Date(Date.UTC(y + 1, m - 1, 1)) : new Date(Date.UTC(y, m, 1))
  return { start, end }
}

/** Creates the period's draft invoice from the plan price. Idempotent per business and period. */
export async function createInvoice(c: C, tenantId: string, period: string, actor: string) {
  if (!PERIOD.test(period)) throw new FouladError("invalid_input", "period must be YYYY-MM")
  const a = await ensureAccount(c, tenantId)
  const [existing] = await svc(c).listBillingInvoices({ tenant_id: tenantId, period, status: { $ne: "void" } }, { take: 1 })
  if (existing) return { invoice: invoiceView(existing), replayed: true }
  if (["complimentary", "cancelled"].includes(a.status)) throw new FouladError("conflict", `This business is ${a.status}; nothing to invoice`, { reason: a.status })
  const tenant = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const plan = await planFor(c, tenant)
  const price = priceOf(plan, a.cycle, a.currency_code)
  if (!plan || !price) throw new FouladError("conflict", "The business's plan has no price for its billing cycle and currency", { reason: "no_price" })
  const rate = String(process.env.SEDRA_BILLING_TAX_RATE ?? "0")
  const tax = fmtMoney(MathBN.div(MathBN.mult(price, rate), 100), a.currency_code)
  const { start, end } = periodBounds(period, a.cycle)
  const seq = (await svc(c).listBillingInvoices({ period }, { take: 10000, withDeleted: true })).length + 1
  const inv = await svc(c).createBillingInvoices({
    tenant_id: tenantId, account_id: a.id, number: `SDR-${a.mode === "sandbox" ? "T" : ""}${period.replace("-", "")}-${String(seq).padStart(4, "0")}`,
    period, status: "draft", mode: a.mode, currency_code: a.currency_code,
    lines: [{ description: `${plan.name} (${a.cycle}, ${period})`, plan_code: plan.code, plan_version: plan.version, quantity: 1, unit_amount: price, amount: price, service_start: start.toISOString(), service_end: end.toISOString() }],
    subtotal: price, tax, total: fmtMoney(MathBN.add(price, tax), a.currency_code), created_by: actor,
  })
  return { invoice: invoiceView(inv), replayed: false }
}

async function adminInvoice(c: C, id: string) {
  const [i] = await svc(c).listBillingInvoices({ id }, { take: 1 })
  if (!i) throw new FouladError("not_found", "Invoice not found")
  return i
}

export async function issueInvoice(c: C, id: string, dueDays = 14) {
  const i = await adminInvoice(c, id)
  if (i.status !== "draft") throw new FouladError("conflict", `Invoice is ${i.status}`, { reason: "invalid_state" })
  const now = new Date()
  return invoiceView(await svc(c).updateBillingInvoices({ id, status: "open", issued_at: now, due_at: new Date(now.getTime() + dueDays * 86_400_000) }))
}

/**
 * Records payment of an open invoice and writes the platform ledger. Sandbox invoices accept only the
 * "sandbox" method; no real money is involved. Live methods are not available until billing is authorized.
 */
export async function markPaid(c: C, id: string, b: { method: "sandbox" | "bank_transfer"; reference?: string }, actor: string) {
  const i = await adminInvoice(c, id)
  if (i.status !== "open") throw new FouladError("conflict", `Invoice is ${i.status}`, { reason: "invalid_state" })
  if (i.mode === "sandbox" && b.method !== "sandbox") throw new FouladError("conflict", "Sandbox invoices can only be settled with the sandbox method", { reason: "sandbox_only" })
  if (i.mode === "live") throw new FouladError("forbidden", "Live platform billing is not authorized yet", { reason: "live_billing_not_authorized" })
  const now = new Date()
  const u = await svc(c).updateBillingInvoices({ id, status: "paid", paid_at: now, payment_method: b.method, payment_reference: b.reference ?? null })
  await svc(c).createBillingLedgerEntries({ tenant_id: i.tenant_id, invoice_id: i.id, kind: "invoice_paid", mode: i.mode, currency_code: i.currency_code, amount: i.total, reference: b.reference ?? null, actor, occurred_at: now })
  const a = await ensureAccount(c, i.tenant_id)
  const line = (i.lines ?? [])[0]
  if (line?.service_start) await svc(c).updateBillingAccounts({ id: a.id, status: "active", activated_at: a.activated_at ?? now, current_period_start: new Date(line.service_start), current_period_end: new Date(line.service_end) })
  return invoiceView(u)
}

export async function voidInvoice(c: C, id: string) {
  const i = await adminInvoice(c, id)
  if (!["draft", "open"].includes(i.status)) throw new FouladError("conflict", "Only draft or open invoices can be voided; paid invoices need a credit note", { reason: "invalid_state" })
  return invoiceView(await svc(c).updateBillingInvoices({ id, status: "void", voided_at: new Date() }))
}

export async function listInvoices(c: C, f: { tenant_id?: string; status?: string; limit: number }) {
  const rows = await svc(c).listBillingInvoices({ ...(f.tenant_id ? { tenant_id: f.tenant_id } : {}), ...(f.status ? { status: f.status } : {}) }, { take: f.limit, order: { created_at: "DESC" } })
  return rows.map((i: any) => ({ ...invoiceView(i), tenant_id: i.tenant_id }))
}

/** Sedra's own revenue, from the platform ledger only. Sandbox entries are reported apart and are not revenue. */
export async function platformRevenue(c: C, o: { from: Date; to: Date }) {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    // A test business's ledger is never Sedra revenue, even in live mode: it is reported with the sandbox entries.
    `select case when b.mode = 'live' and not exists (select 1 from foulad_tenant tx where tx.id = b.tenant_id and ${testBusinessSql("tx")}) then 'live' else 'sandbox' end as mode,
            b.currency_code, count(*)::int as entries, sum(b.amount::numeric)::text as amount
       from foulad_billing_ledger b
      where b.deleted_at is null and b.occurred_at >= ? and b.occurred_at < ?
      group by 1, 2 order by 1, 2`,
    [o.from.toISOString(), o.to.toISOString()]
  )
  const fmt = (r: any) => ({ currency_code: r.currency_code, entries: r.entries, amount: fmtMoney(r.amount, r.currency_code) })
  return { live: rows.filter((r: any) => r.mode === "live").map(fmt), sandbox_test: rows.filter((r: any) => r.mode === "sandbox").map(fmt) }
}
