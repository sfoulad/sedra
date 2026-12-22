import { testBusinessSql } from "./test-business"
import { ContainerRegistrationKeys, MathBN } from "@medusajs/framework/utils"
import { BILLING_MODULE } from "../../modules/billing"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { fmtMoney } from "./booking/engine"
import { limitOf, nextOffsetCursor, offsetFrom } from "./paging"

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
export function priceOf(plan: any, cycle: "monthly" | "yearly", currency: string, provider?: string | null): string | null {
  // A provider with its own price for this plan (offer.provider_prices, for example Apple) charges that; everyone else, Tap
  // included, charges the default price.
  const own = provider ? require("./subscriptions/provider-pricing").providerPriceOf(plan, provider, cycle, currency) : null
  if (own) return fmtMoney(own, currency)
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

export const invoiceView = (i: any) => ({
  id: i.id, number: i.number, period: i.period, status: i.status, mode: i.mode, currency_code: i.currency_code, lines: i.lines,
  subtotal: i.subtotal, tax: i.tax, total: i.total, issued_at: i.issued_at, due_at: i.due_at, paid_at: i.paid_at,
  payment_method: i.payment_method, voided_at: i.voided_at, created_at: i.created_at,
  // Additive (subscription billing through a provider).
  provider: i.provider ?? null, kind: i.kind ?? null, fee_source: i.fee_source ?? null, fee_rate: i.fee_rate ?? null, fee_amount: i.fee_amount ?? null, net_amount: i.net_amount ?? null,
  payment_url: i.payment_url ?? null,
  // Additive (refunds): a credit note names the invoice it credits; a paid invoice reports what was refunded or charged back.
  credit_for_invoice_id: i.credit_for_invoice_id ?? null,
  refunded_total: i.refunded_total ?? "0",
  refund_status: i.kind === "credit_note" ? null : refundStatusOf(i),
})

/** none | partially_refunded | refunded, from the invoice's total and what was refunded (refunds.ts). */
export function refundStatusOf(i: { total?: any; refunded_total?: any }): "none" | "partially_refunded" | "refunded" {
  const r = i.refunded_total ?? "0"
  if (!MathBN.gt(r, 0)) return "none"
  return !MathBN.lt(r, i.total ?? 0) ? "refunded" : "partially_refunded"
}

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

/** Statuses a business may filter its invoice history by; drafts are never shown to the business. */
export const BUSINESS_INVOICE_STATUSES = ["open", "paid", "void"] as const

/**
 * This business's Sedra subscription invoice history (read only), newest first, paged with an opaque offset cursor.
 * Same view as the overview's `invoices` (invoiceView): exact decimal strings, no credentials. Tenant scoped by the
 * filter itself; drafts are excluded. Optional `status` (open | paid | void).
 */
export async function listBusinessInvoices(c: C, tenantId: string, q: { limit?: unknown; cursor?: unknown; status?: unknown }) {
  const status = q.status === undefined || q.status === "" ? undefined : String(q.status)
  if (status !== undefined && !(BUSINESS_INVOICE_STATUSES as readonly string[]).includes(status)) {
    throw new FouladError("invalid_input", `status must be one of ${BUSINESS_INVOICE_STATUSES.join(", ")}`)
  }
  const limit = limitOf(q, 50)
  const offset = offsetFrom(q)
  const [rows, count] = await svc(c).listAndCountBillingInvoices(
    { tenant_id: tenantId, status: status ?? { $ne: "draft" } },
    { take: limit, skip: offset, order: { created_at: "DESC", id: "DESC" } },
  )
  return { invoices: rows.map(invoiceView), count, limit, next_cursor: nextOffsetCursor(offset, rows.length, count) }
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

/**
 * Subscription billing options for `createInvoice` (additive; omitted = the original behaviour).
 *  - plan / cycle: invoice this plan and cycle instead of the business's current ones (a renewal into a scheduled plan, a purchase);
 *  - service: the exact service window (a renewal's real period) instead of the calendar bounds of `period`;
 *  - period_key: the uniqueness key when it is not just `period` (a proration charge inside an already invoiced month);
 *  - line: a custom single line (a prorated upgrade), amounts as decimal strings;
 *  - force: invoice a business whose account is complimentary (a free business buying a package);
 *  - kind / provider: recorded on the invoice.
 */
export type InvoiceOpts = {
  plan?: any; cycle?: "monthly" | "yearly"; service?: { start: Date; end: Date }; period_key?: string
  line?: { description: string; amount: string }; force?: boolean; kind?: string; provider?: string
}

/**
 * Creates the period's draft invoice from the plan price. Idempotent per business and period (one non-void invoice per
 * account and period key: the database refuses a second one).
 */
export async function createInvoice(c: C, tenantId: string, period: string, actor: string, opts: InvoiceOpts = {}) {
  if (!PERIOD.test(period)) throw new FouladError("invalid_input", "period must be YYYY-MM")
  const key = opts.period_key ?? period
  const a = await ensureAccount(c, tenantId)
  const [existing] = await svc(c).listBillingInvoices({ tenant_id: tenantId, period: key, status: { $ne: "void" } }, { take: 1 })
  if (existing) return { invoice: invoiceView(existing), replayed: true }
  if (!opts.force && ["complimentary", "cancelled"].includes(a.status)) throw new FouladError("conflict", `This business is ${a.status}; nothing to invoice`, { reason: a.status })
  const tenant = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const plan = opts.plan ?? (await planFor(c, tenant))
  const cycle = opts.cycle ?? a.cycle
  const price = opts.line ? fmtMoney(opts.line.amount, a.currency_code) : priceOf(plan, cycle, a.currency_code, opts.provider)
  if (!plan || !price) throw new FouladError("conflict", "The business's plan has no price for its billing cycle and currency", { reason: "no_price" })
  const rate = String(process.env.SEDRA_BILLING_TAX_RATE ?? "0")
  const tax = fmtMoney(MathBN.div(MathBN.mult(price, rate), 100), a.currency_code)
  const { start, end } = opts.service ?? periodBounds(period, cycle)
  const seq = (await svc(c).listBillingInvoices({ period: key }, { take: 10000, withDeleted: true })).length + 1
  const inv = await svc(c).createBillingInvoices({
    tenant_id: tenantId, account_id: a.id, number: `SDR-${a.mode === "sandbox" ? "T" : ""}${key.replace(/[^0-9A-Za-z]/g, "")}-${String(seq).padStart(4, "0")}`,
    period: key, status: "draft", mode: a.mode, currency_code: a.currency_code,
    lines: [{ description: opts.line?.description ?? `${plan.name} (${cycle}, ${period})`, plan_code: plan.code, plan_version: plan.version, cycle, quantity: 1, unit_amount: price, amount: price, service_start: start.toISOString(), service_end: end.toISOString(), price_provider: opts.provider ?? null }],
    subtotal: price, tax, total: fmtMoney(MathBN.add(price, tax), a.currency_code), created_by: actor,
    ...(opts.kind ? { kind: opts.kind } : {}), ...(opts.provider ? { provider: opts.provider } : {}),
  })
  return { invoice: invoiceView(inv), replayed: false }
}

export async function adminInvoice(c: C, id: string) {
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

/**
 * Records a provider payment of an open invoice (Tap): the invoice becomes paid with the provider's charge id as the
 * payment reference, and the platform ledger gets the entry with the provider's processing fee. Tap's charge response carries
 * no fee, so a Tap payment records an ESTIMATE (`fee.estimate_rate` x total, fee_source "estimated", fee_rate recorded);
 * `fee.amount` (fee_source "provider") exists for a fee known at payment time. `applyProviderFee` replaces an estimate
 * when the actual fee arrives from the payout report or a manual import. Exact decimals in the currency's precision, no float: fee_amount + net_amount = total. Subscription revenue
 * lives only here (foulad_billing_*), never in merchant payment or finance tables. Idempotent: an invoice that is already
 * paid with the same reference is returned unchanged. It does not touch the billing account: the lifecycle does.
 */
export async function recordProviderPayment(c: C, id: string, b: { method: string; reference: string; provider: string; fee: { amount?: string | null; estimate_rate: string } }, actor: string) {
  const i = await adminInvoice(c, id)
  if (i.status === "paid" && i.payment_reference === b.reference) return { invoice: invoiceView(i), replayed: true }
  if (i.status !== "open") throw new FouladError("conflict", `Invoice is ${i.status}`, { reason: "invalid_state" })
  const now = new Date()
  const actual = b.fee.amount !== undefined && b.fee.amount !== null
  const fees = feeParts(i, actual ? { amount: b.fee.amount! } : { rate: b.fee.estimate_rate })
  const u = await svc(c).updateBillingInvoices({ id, status: "paid", paid_at: now, payment_method: b.method, payment_reference: b.reference, provider: b.provider, ...fees })
  await svc(c).createBillingLedgerEntries({ tenant_id: i.tenant_id, invoice_id: i.id, kind: "invoice_paid", mode: i.mode, currency_code: i.currency_code, amount: i.total, reference: b.reference, actor, provider: b.provider, ...fees, occurred_at: now })
  return { invoice: invoiceView(u), replayed: false }
}

/**
 * The fee reconciliation input: rows of { charge_id, fee_amount } from Tap's payout report or a manual import. Idempotent
 * per charge id (importing the same file twice changes nothing). Returns a result per row; unknown charges are reported,
 * not an error.
 */
export async function importProviderFees(c: C, rows: Array<{ charge_id: string; fee_amount: string }>) {
  const results: Array<{ charge_id: string; result: "updated" | "unchanged" | "not_found" | "invalid" }> = []
  for (const r of rows) {
    try { results.push({ charge_id: r.charge_id, result: (await applyProviderFee(c, r.charge_id, r.fee_amount)).result }) }
    catch (e: any) { if (e instanceof FouladError && e.details && (e.details as any).reason === "invalid_fee") results.push({ charge_id: r.charge_id, result: "invalid" }); else throw e }
  }
  return { rows: results, updated: results.filter((x) => x.result === "updated").length }
}

function feeParts(i: any, f: { amount: string } | { rate: string }) {
  const total = MathBN.convert(i.total)
  const raw = "amount" in f ? f.amount : MathBN.mult(i.total, f.rate)
  const fee = fmtMoney(raw, i.currency_code)
  if (MathBN.lt(fee, 0) || MathBN.gt(fee, total)) throw new FouladError("invalid_input", "A fee must be between zero and the invoice total", { reason: "invalid_fee" })
  return {
    fee_source: "amount" in f ? "provider" : "estimated", fee_rate: "rate" in f ? f.rate : null,
    fee_amount: fee, net_amount: fmtMoney(MathBN.sub(i.total, fee), i.currency_code),
  }
}

/**
 * Replaces a charge's estimated fee with the provider's actual fee (payout report or manual import), keyed by
 * the charge id: idempotent (the same fee again changes nothing; a corrected provider fee replaces the earlier one). Only
 * the fee fields of the paid invoice and its ledger entry change, never the amounts or anything else (the ledger is
 * otherwise append-only). Returns what it did.
 */
export async function applyProviderFee(c: C, chargeId: string, fee: string): Promise<{ result: "updated" | "unchanged" | "not_found" }> {
  const [i] = await svc(c).listBillingInvoices({ payment_reference: chargeId, status: "paid" }, { take: 1 })
  if (!i) return { result: "not_found" }
  const next = feeParts(i, { amount: fee })
  if (i.fee_source === "provider" && i.fee_amount === next.fee_amount) return { result: "unchanged" }
  await svc(c).updateBillingInvoices({ id: i.id, ...next })
  const entries = await svc(c).listBillingLedgerEntries({ invoice_id: i.id, kind: "invoice_paid", reference: chargeId }, { take: 5 })
  for (const e of entries) await svc(c).updateBillingLedgerEntries({ id: e.id, ...next })
  return { result: "updated" }
}

export async function voidInvoice(c: C, id: string, opts: { checked?: boolean } = {}) {
  const i = await adminInvoice(c, id)
  if (!["draft", "open"].includes(i.status)) throw new FouladError("conflict", "Only draft or open invoices can be voided; paid invoices need a credit note", { reason: "invalid_state" })
  // An invoice that has a provider charge is never voided blind: the charge is re-read first (tap-flow.ts safeVoid), so a pending or captured payment cannot lose its invoice.
  if (!opts.checked && i.provider_charge_id) { await require("./subscriptions/tap-flow").voidInvoiceChecked(c, id); return invoiceView(await adminInvoice(c, id)) }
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
            b.currency_code, count(*)::int as entries, sum(b.amount::numeric)::text as amount,
            sum(case when b.fee_source = 'provider' then b.fee_amount::numeric else 0 end)::text as fee_actual,
            sum(case when b.fee_source = 'estimated' then b.fee_amount::numeric else 0 end)::text as fee_estimated,
            sum(coalesce(b.net_amount::numeric, b.amount::numeric))::text as net_amount
       from foulad_billing_ledger b
      where b.deleted_at is null and b.occurred_at >= ? and b.occurred_at < ?
      group by 1, 2 order by 1, 2`,
    [o.from.toISOString(), o.to.toISOString()]
  )
  // Additive: provider fees (Tap) split into the actual fees and the estimated ones, and the net after them. `fees_are_estimated` is true while any fee in the row is still an estimate.
  const fmt = (r: any) => ({
    currency_code: r.currency_code, entries: r.entries, amount: fmtMoney(r.amount, r.currency_code),
    fee_actual: fmtMoney(r.fee_actual ?? 0, r.currency_code), fee_estimated: fmtMoney(r.fee_estimated ?? 0, r.currency_code), net_amount: fmtMoney(r.net_amount ?? r.amount, r.currency_code),
    fees_are_estimated: Number(r.fee_estimated ?? 0) > 0,
  })
  // Additive: the same entries split by the provider that took the money (null = recorded by an administrator).
  const { rows: byProvider } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select case when b.mode = 'live' and not exists (select 1 from foulad_tenant tx where tx.id = b.tenant_id and ${testBusinessSql("tx")}) then 'live' else 'sandbox' end as mode,
            b.currency_code, b.provider, count(*)::int as entries, sum(b.amount::numeric)::text as amount
       from foulad_billing_ledger b
      where b.deleted_at is null and b.occurred_at >= ? and b.occurred_at < ?
      group by 1, 2, 3 order by 1, 2, 3`,
    [o.from.toISOString(), o.to.toISOString()]
  )
  const fmtP = (r: any) => ({ provider: r.provider ?? null, currency_code: r.currency_code, entries: r.entries, amount: fmtMoney(r.amount, r.currency_code) })
  return {
    live: rows.filter((r: any) => r.mode === "live").map(fmt), sandbox_test: rows.filter((r: any) => r.mode === "sandbox").map(fmt),
    by_provider: { live: byProvider.filter((r: any) => r.mode === "live").map(fmtP), sandbox_test: byProvider.filter((r: any) => r.mode === "sandbox").map(fmtP) },
  }
}
