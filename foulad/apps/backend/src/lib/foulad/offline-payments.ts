import crypto from "crypto"
import { writeTenantSettingKeys } from "./tenant-settings"
import { ContainerRegistrationKeys, MathBN, Modules } from "@medusajs/framework/utils"
import { capturePaymentWorkflow, createOrderPaymentCollectionWorkflow, refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { MERCHANT_PAYMENTS_MODULE } from "../../modules/merchant-payments"
import { TENANT_MODULE } from "../../modules/tenant"
import { BOOKING_MODULE } from "../../modules/booking"
import { FouladError } from "./errors"
import { provenanceOf, stripProvenance } from "./external-refund-guard"
import { TenantScope } from "./scope"
import { currencyDecimals, hasAtMostDecimals, refundFitsRemaining } from "./money-precision"
import { bookingRefundKeys, refundLockKey, refundOfKey, withRefundLock } from "./refund-lock"
import { withOrderCreditLock } from "./order-credit-lock"

/**
 * Offline payments: money a business receives outside an online gateway (cash on delivery, cash at pickup,
 * bank transfer, card terminal, cash in store). One ledger serves orders and reservations (and later POS).
 *
 * - Checkout with an offline method creates an order whose payment is only AUTHORIZED (a promise to pay):
 *   nothing is marked paid when the order is placed.
 * - Recording a payment creates a real Medusa capture on the order's offline payment (pp_offline_sedra), so
 *   paid_total, outstanding and every report are derived from recorded money. Reservations update the
 *   booking's paid amount. Each entry carries method, amount, currency, date, reference, note and who recorded it.
 * - A reversal (recorded by mistake) is a new entry plus a Medusa refund; the original stays. Reports exclude
 *   reversals from both "paid" and "refunds". Refund records are money given back.
 * - Manually recorded payments are labelled source "manual" (verification "manually_recorded"); gateway
 *   payments are "provider_verified". Merchant money, never Sedra revenue.
 */
export const OFFLINE_PROVIDER_ID = "pp_offline_sedra"
export const OFFLINE_METHODS = {
  cash_on_delivery: { label: { en: "Cash on delivery", ar: "الدفع نقداً عند التوصيل" }, checkout: "delivery" },
  cash_at_pickup: { label: { en: "Cash at pickup", ar: "الدفع نقداً عند الاستلام" }, checkout: "pickup" },
  bank_transfer: { label: { en: "Bank transfer", ar: "تحويل بنكي" }, checkout: "any" },
  card_terminal: { label: { en: "Card on delivery or pickup", ar: "الدفع بالبطاقة عند الاستلام" }, checkout: "optional" },
  cash_in_store: { label: { en: "Cash in store", ar: "نقداً في المتجر" }, checkout: "never" },
} as const
export type OfflineMethod = keyof typeof OFFLINE_METHODS
export const OFFLINE_METHOD_IDS = Object.keys(OFFLINE_METHODS) as OfflineMethod[]

type C = any
export const svc = (c: C) => c.resolve(MERCHANT_PAYMENTS_MODULE)
export const decimalsOf = currencyDecimals
/** Idempotency-key prefix of a refund only RECORDED against a gateway payment (never sent to the provider). */
export const EXTERNAL_REFUND_KEY_PREFIX = "external_refund:"
/** Refund records of money returned at the provider's own portal (external_refund_*): not offline cash, kept apart in offline sums. */
export const isExternalRefund = (r: any) => typeof r?.source === "string" && r.source.startsWith("external_")
export const round = (n: number, cur: string) => Number(n.toFixed(decimalsOf(cur)))
export const EPS = 0.0005

/* ---------------------------------------------------------------- merchant configuration */

export type MethodConfig = {
  enabled: boolean
  offer_at_checkout?: boolean
  label_en?: string | null
  label_ar?: string | null
  instructions_en?: string | null
  instructions_ar?: string | null
  bank?: { bank_name: string; account_name: string; iban: string; swift?: string | null; reference_instructions_en?: string | null; reference_instructions_ar?: string | null } | null
}

const settingsOf = (t: any) => (typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings) ?? {}

export function offlineConfig(t: any): Record<OfflineMethod, MethodConfig> {
  const s = settingsOf(t).offline_payments ?? {}
  return Object.fromEntries(OFFLINE_METHOD_IDS.map((m) => [m, { enabled: false, ...(s[m] ?? {}) }])) as any
}

/** Full configuration for the business's own team (Payment Settings). */
export function offlineMethodsView(t: any) {
  const cfg = offlineConfig(t)
  return OFFLINE_METHOD_IDS.map((m) => ({
    method: m,
    default_label: OFFLINE_METHODS[m].label,
    checkout: OFFLINE_METHODS[m].checkout,
    offered_at_checkout: offeredAtCheckout(m, cfg[m]),
    ...cfg[m],
    offer_at_checkout: cfg[m].offer_at_checkout ?? OFFLINE_METHODS[m].checkout !== "optional",
  }))
}

const offeredAtCheckout = (m: OfflineMethod, c: MethodConfig) =>
  c.enabled && OFFLINE_METHODS[m].checkout !== "never" && (OFFLINE_METHODS[m].checkout === "optional" ? c.offer_at_checkout === true : c.offer_at_checkout !== false)

export const IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/

export async function setOfflineMethods(c: C, tenantId: string, patch: Partial<Record<OfflineMethod, Partial<MethodConfig>>>) {
  const tenants = c.resolve(TENANT_MODULE)
  const t = await tenants.retrieveTenant(tenantId)
  const cur = offlineConfig(t)
  const next: any = { ...cur }
  for (const [m, p] of Object.entries(patch) as [OfflineMethod, Partial<MethodConfig>][]) {
    if (!OFFLINE_METHODS[m]) throw new FouladError("invalid_input", `Unknown offline method ${m}`)
    const merged: MethodConfig = { ...cur[m], ...p }
    if (merged.bank) merged.bank = { ...merged.bank, iban: merged.bank.iban.replace(/\s+/g, "").toUpperCase() }
    if (m === "bank_transfer" && merged.enabled) {
      if (!merged.bank?.bank_name || !merged.bank.account_name || !merged.bank.iban) throw new FouladError("invalid_input", "Bank transfer needs the bank name, account name and IBAN", { reason: "bank_details_required" })
      if (!IBAN.test(merged.bank.iban)) throw new FouladError("invalid_input", "The IBAN is not valid", { reason: "invalid_iban" })
    }
    if (m !== "bank_transfer" && merged.bank) throw new FouladError("invalid_input", "Only bank transfer takes bank details")
    if (m === "cash_in_store" && merged.offer_at_checkout) throw new FouladError("invalid_input", "Cash in store is recorded at the shop, not offered at website checkout")
    next[m] = merged
  }
  const settings = await writeTenantSettingKeys(c, t.id, { offline_payments: next })
  return offlineMethodsView({ ...t, settings })
}

/** Methods the website checkout may offer, with the customer-facing text. */
export function checkoutOfflineMethods(t: any, locale = "en") {
  const cfg = offlineConfig(t)
  const ar = locale === "ar"
  return OFFLINE_METHOD_IDS.filter((m) => offeredAtCheckout(m, cfg[m])).map((m) => {
    const x = cfg[m]
    return {
      id: `${OFFLINE_PROVIDER_ID}:${m}`, provider_id: OFFLINE_PROVIDER_ID, provider: "offline", method: m, mode: "live", kind: "offline",
      applies_to: OFFLINE_METHODS[m].checkout === "optional" ? "any" : OFFLINE_METHODS[m].checkout,
      name: (ar ? x.label_ar : x.label_en) || OFFLINE_METHODS[m].label[ar ? "ar" : "en"],
      name_en: x.label_en || OFFLINE_METHODS[m].label.en, name_ar: x.label_ar || OFFLINE_METHODS[m].label.ar,
      instructions_en: x.instructions_en ?? null, instructions_ar: x.instructions_ar ?? null,
      bank: m === "bank_transfer" && x.bank ? x.bank : null,
    }
  })
}

/** Server-side check at checkout: the method is enabled for this business and fits the chosen delivery option. */
export async function assertCheckoutMethod(c: C, tenantId: string, method: string, sessionId: string) {
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const m = checkoutOfflineMethods(t).find((x) => x.method === method)
  if (!m) throw new FouladError("conflict", "This payment method is not offered by this business", { reason: "method_not_enabled" })
  if (m.applies_to === "any") return m
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select so.data, sot.code from payment_session ps
       join cart_payment_collection cpc on cpc.payment_collection_id = ps.payment_collection_id and cpc.deleted_at is null
       join cart_shipping_method csm on csm.cart_id = cpc.cart_id and csm.deleted_at is null
       left join shipping_option so on so.id = csm.shipping_option_id
       left join shipping_option_type sot on sot.id = so.shipping_option_type_id
      where ps.id = ?`, [sessionId])
  if (!rows.length) return m // manual orders and reservations: no delivery choice to check
  const pickup = rows.some((r: any) => r.data?.pickup || /-pickup(-|$)/.test(r.code ?? ""))
  if (m.applies_to === "pickup" && !pickup) throw new FouladError("conflict", "Cash at pickup needs a pickup delivery option", { reason: "method_needs_pickup" })
  if (m.applies_to === "delivery" && pickup) throw new FouladError("conflict", "Cash on delivery needs a delivery option", { reason: "method_needs_delivery" })
  return m
}

/* ---------------------------------------------------------------- targets (order or reservation) */

export type Target = { type: "order" | "booking"; id: string }
export type OrderPayment = { id: string; provider_id: string; amount: number; captured: number; refunded: number; canceled: boolean; method: string | null; refund_list: Array<{ amount: number; key: string | null }> }
/** Refunded total without the refund made under `key` (a retry replays that refund; it must not count twice against the remaining). */
const refundedWithout = (p: OrderPayment, key: string | null) => (key ? p.refund_list.reduce((t, r) => (r.key === key ? t : t + r.amount), 0) : p.refunded)

const ORDER_BALANCE_FIELDS = ["id", "display_id", "status", "currency_code", "total", "sales_channel_id", "is_draft_order", "summary.*",
  "payment_collections.id", "payment_collections.payments.id", "payment_collections.payments.amount", "payment_collections.payments.provider_id",
  "payment_collections.payments.data", "payment_collections.payments.canceled_at", "payment_collections.payments.captures.amount", "payment_collections.payments.refunds.amount", "payment_collections.payments.refunds.idempotency_key"]

/** The business's own (non-draft) orders among `ids`, in one query. Orders of other businesses are left out. */
async function ordersOf(ctx: any, ids: string[]) {
  const scIds = await TenantScope.salesChannelIds(ctx.container, ctx.tenantId)
  const { data } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order", fields: ORDER_BALANCE_FIELDS, filters: { id: ids } })
  return (data as any[]).filter((o) => o && !o.is_draft_order && scIds.includes(o.sales_channel_id))
}

async function orderOf(ctx: any, id: string) {
  const [o] = await ordersOf(ctx, [id])
  if (!o) throw new FouladError("not_found", "Order not found in this business")
  return o
}

const paymentsOf = (o: any): OrderPayment[] =>
  (o.payment_collections ?? []).flatMap((pc: any) => pc.payments ?? []).map((p: any) => ({
    id: p.id, provider_id: p.provider_id, amount: Number(p.amount), canceled: !!p.canceled_at, method: p.data?.method ?? null,
    captured: (p.captures ?? []).reduce((s: number, x: any) => s + Number(x.amount), 0),
    refunded: (p.refunds ?? []).reduce((s: number, x: any) => s + Number(x.amount), 0),
    refund_list: (p.refunds ?? []).map((x: any) => ({ amount: Number(x.amount), key: x.idempotency_key ?? null })),
  }))

async function ledger(c: C, tenantId: string, target: Target) {
  return svc(c).listPaymentRecords({ tenant_id: tenantId, target_type: target.type, target_id: target.id }, { take: 500, order: { created_at: "ASC" } })
}

/** Balance of an order from the order (with ORDER_BALANCE_FIELDS) and its ledger records (oldest first). */
function orderBalance(o: any, rec: any[]) {
  const target: Target = { type: "order", id: o.id }
  const reversed = rec.filter((r: any) => r.kind === "reversal").reduce((s: number, r: any) => s + Number(r.amount), 0)
  const offlineRefunds = rec.filter((r: any) => r.kind === "refund" && !isExternalRefund(r)).reduce((s: number, r: any) => s + Number(r.amount), 0)
  const pays = paymentsOf(o)
  const cur = o.currency_code
  // Medusa's order summary: current total (after refunds, which lower the order value), money captured,
  // refunded and still owed. Reversals are corrections: excluded from paid and from refunds.
  const sm = o.summary ?? {}
  const v = (k: string) => Number(sm[`raw_${k}`]?.value ?? sm[k] ?? 0)
  const total = v("current_order_total"), paid = round(v("paid_total") - reversed, cur), refunded = round(v("refunded_total") - reversed, cur)
  const offline = pays.filter((p) => p.provider_id === OFFLINE_PROVIDER_ID && !p.canceled)
  return {
    target, currency_code: cur, total, original_total: v("original_order_total"), paid, refunded,
    outstanding: Math.max(0, round(v("pending_difference"), cur)), canceled: o.status === "canceled", order: o, payments: pays,
    awaiting_offline_method: offline.find((p) => p.method)?.method ?? null, records: rec, offline_refunds: offlineRefunds,
  }
}

/**
 * payment_summary (balanceView) for many orders of the business in two queries (orders, then ledger records), the
 * same figures balanceOf gives one order. Orders not in this business are absent from the map.
 */
export async function orderPaymentSummaries(ctx: any, ids: string[]) {
  const out = new Map<string, ReturnType<typeof balanceView>>()
  const unique = [...new Set(ids)]
  if (!unique.length) return out
  const orders = await ordersOf(ctx, unique)
  if (!orders.length) return out
  const rec = await svc(ctx.container).listPaymentRecords({ tenant_id: ctx.tenantId, target_type: "order", target_id: orders.map((o) => o.id) }, { take: null, order: { created_at: "ASC" } })
  const byOrder = new Map<string, any[]>()
  for (const r of rec) byOrder.set(r.target_id, [...(byOrder.get(r.target_id) ?? []), r])
  for (const o of orders) out.set(o.id, balanceView(orderBalance(o, byOrder.get(o.id) ?? [])))
  return out
}

/** Balance of an order or reservation: what is due, what was received (net of reversals), and what is outstanding. */
export async function balanceOf(ctx: any, target: Target) {
  const c = ctx.container
  const rec = await ledger(c, ctx.tenantId, target)
  const offlineRefunds = rec.filter((r: any) => r.kind === "refund" && !isExternalRefund(r)).reduce((s: number, r: any) => s + Number(r.amount), 0)
  if (target.type === "order") return { ...orderBalance(await orderOf(ctx, target.id), rec), booking: undefined }
  const [b] = await c.resolve(BOOKING_MODULE).listBookings({ id: target.id, tenant_id: ctx.tenantId }, { take: 1 })
  if (!b) throw new FouladError("not_found", "Reservation not found in this business")
  const cur = b.currency_code, total = Number(b.price), paid = Number(b.paid_amount)
  return {
    target, currency_code: cur, total, paid, refunded: offlineRefunds, outstanding: Math.max(0, round(total - paid, cur)),
    canceled: ["cancelled", "expired", "rescheduled"].includes(b.status), booking: b, payments: [] as OrderPayment[], awaiting_offline_method: null, records: rec, offline_refunds: offlineRefunds,
  }
}

/** Status of the money side only (independent of order and fulfillment status). */
export function paymentStateOf(b: { total: number; paid: number; refunded: number; outstanding: number }) {
  if (b.refunded > EPS && b.refunded >= b.paid - EPS && b.paid > EPS) return "refunded"
  if (b.refunded > EPS) return "partially_refunded"
  if (b.paid <= EPS) return b.total <= EPS ? "not_required" : "not_paid"
  return b.outstanding > EPS ? "partially_paid" : "paid"
}

/* ---------------------------------------------------------------- attachments */

const KINDS: [string, (b: Buffer) => boolean][] = [
  ["image/png", (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ["image/jpeg", (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["application/pdf", (b) => b.subarray(0, 5).toString("latin1") === "%PDF-"],
]
export const MAX_ATTACHMENT = 2 * 1024 * 1024

export async function storeAttachment(c: C, tenantId: string, a: { data_base64: string; filename?: string }, by: string) {
  const buf = Buffer.from(a.data_base64, "base64")
  if (!buf.length || buf.length > MAX_ATTACHMENT) throw new FouladError("invalid_input", "The receipt must be a file of at most 2 MB", { reason: "attachment_size" })
  const kind = KINDS.find(([, ok]) => ok(buf))?.[0]
  if (!kind) throw new FouladError("invalid_input", "The receipt must be a PNG, JPEG or PDF file", { reason: "attachment_type" })
  const row = await svc(c).createPaymentAttachments({ tenant_id: tenantId, content_type: kind, size: buf.length, filename: a.filename?.slice(0, 120) ?? null, sha256: crypto.createHash("sha256").update(buf).digest("hex"), data_base64: buf.toString("base64"), uploaded_by: by })
  return row
}

export async function attachmentOf(c: C, tenantId: string, recordId: string) {
  const [r] = await svc(c).listPaymentRecords({ id: recordId, tenant_id: tenantId }, { take: 1 })
  if (!r?.attachment_id) throw new FouladError("not_found", "No receipt for this payment")
  const [a] = await svc(c).listPaymentAttachments({ id: r.attachment_id, tenant_id: tenantId }, { take: 1 })
  if (!a) throw new FouladError("not_found", "No receipt for this payment")
  return { content_type: a.content_type, filename: a.filename, body: Buffer.from(a.data_base64, "base64") }
}

/* ---------------------------------------------------------------- views */

export function recordView(r: any, byId: Map<string, any> = new Map()) {
  const rev = r.reversed_by_id ? byId.get(r.reversed_by_id) : null
  return {
    id: r.id, target_type: r.target_type, target_id: r.target_id, kind: r.kind, method: r.method, method_label: (OFFLINE_METHODS as any)[r.method]?.label ?? null,
    amount: Number(r.amount), currency_code: r.currency_code, received_at: r.received_at, reference: r.reference, note: stripProvenance(r.note),
    source: isExternalRefund(r) ? "external_refund" : "manual",
    verification: r.source === "external_pending" ? "pending_reconciliation" : r.source === "external_verified" ? "provider_verified" : r.source === "external_confirmed" ? "person_confirmed" : "manually_recorded",
    ...(isExternalRefund(r) ? { requested_by: provenanceOf(r.note), independent_confirmation_required: r.source === "external_pending" } : {}),
    ...(isExternalRefund(r) ? { status: r.source === "external_pending" ? "pending_reconciliation" : "recorded", provider: r.method, provider_refund_reference: r.reference } : {}),
    recorded_by: { id: r.recorded_by, name: r.recorded_by_name }, recorded_at: r.created_at,
    confirmed: r.confirmed_at ? { by: r.confirmed_by, at: r.confirmed_at } : null,
    reverses_id: r.reverses_id, reversed: r.reversed_by_id ? { record_id: r.reversed_by_id, by: rev?.recorded_by ?? null, by_name: rev?.recorded_by_name ?? null, at: rev?.created_at ?? null, reason: rev?.note ?? null } : null,
    has_attachment: !!r.attachment_id,
    medusa: { payment_id: r.medusa_payment_id, capture_id: r.medusa_capture_id, refund_id: r.medusa_refund_id },
  }
}
export const recordsView = (rows: any[]) => {
  const byId = new Map(rows.map((r) => [r.id, r]))
  return rows.map((r) => recordView(r, byId))
}

/* ---------------------------------------------------------------- recording */

const locks = new Map<string, Promise<unknown>>()
/** Serializes money changes per order or reservation (single shared-mode instance). */
export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(fn)
  locks.set(key, run)
  try { return await run } finally { if (locks.get(key) === run) locks.delete(key) }
}

/** Reservations only: recordPayment updates a booking's paid amount read-modify-write under this process-local lock, so refunds take it too (always after the advisory lock). */
const localLockForBooking = <T>(type: string, id: string, fn: () => Promise<T>) => (type === "booking" ? withLock(`booking:${id}`, fn) : fn())

export function assertAmount(amount: number, cur: string) {
  const d = decimalsOf(cur)
  if (!(amount > 0)) throw new FouladError("invalid_input", "The amount must be more than zero")
  if (!hasAtMostDecimals(amount, d)) throw new FouladError("invalid_input", `At most ${d} decimals for ${cur.toUpperCase()}`, { reason: "too_many_decimals" })
}

export async function actorName(c: C, actor: any) {
  if (actor.type !== "user") return actor.name ?? null
  const [u] = await c.resolve(Modules.USER).listUsers({ id: actor.id }, { take: 1 }).catch(() => [])
  return [u?.first_name, u?.last_name].filter(Boolean).join(" ") || u?.email || null
}

/** An authorized offline payment on the order with at least `amount` left to capture; created when missing. */
async function offlinePaymentFor(ctx: any, b: any, amount: number, method: string) {
  const usable = b.payments.find((p: OrderPayment) => p.provider_id === OFFLINE_PROVIDER_ID && !p.canceled && p.amount - p.captured >= amount - EPS)
  if (usable) return usable.id
  const c = ctx.container
  const { result } = await createOrderPaymentCollectionWorkflow(c).run({ input: { order_id: b.target.id, amount: b.outstanding } })
  const pc = Array.isArray(result) ? result[0] : result
  const pay = c.resolve(Modules.PAYMENT)
  const session = await pay.createPaymentSession(pc.id, { provider_id: OFFLINE_PROVIDER_ID, currency_code: b.currency_code, amount: b.outstanding, data: { method }, context: { sedra_recorded: true } as any })
  const p = await pay.authorizePaymentSession(session.id, {})
  return p.id
}

export type RecordInput = {
  target: Target; amount: number; method: OfflineMethod; reference?: string | null; received_at?: string | null; note?: string | null
  attachment?: { data_base64: string; filename?: string } | null; allow_duplicate?: boolean; idempotency_key?: string | null
}

export async function recordPayment(ctx: any, i: RecordInput) {
  const c = ctx.container
  // A reservation's paid amount is updated read-modify-write, so every writer of it must exclude every other, across
  // processes: recordPayment takes the booking's advisory key (same key as recordRefund, reversePayment and cancelBooking,
  // always taken first), then the process-local lock. Without it a cancellation or refund on another instance could read a
  // stale paid_amount. Nothing is recorded when the lock is not obtained in time (409 refund_in_progress, retry is safe).
  const inner = async () => {
    if (i.idempotency_key) {
      const [prev] = await svc(c).listPaymentRecords({ tenant_id: ctx.tenantId, idempotency_key: i.idempotency_key }, { take: 1 })
      if (prev) return { record: recordView(prev), replayed: true }
    }
    const b = await balanceOf(ctx, i.target)
    if (b.canceled) throw new FouladError("conflict", "This order or reservation is cancelled", { reason: "target_canceled" })
    assertAmount(i.amount, b.currency_code)
    if (b.outstanding <= EPS) throw new FouladError("conflict", "Nothing is outstanding", { reason: "nothing_outstanding", outstanding: 0 })
    if (i.amount - b.outstanding > EPS) throw new FouladError("conflict", `The amount is more than the outstanding ${b.outstanding.toFixed(decimalsOf(b.currency_code))} ${b.currency_code.toUpperCase()}`, { reason: "exceeds_outstanding", outstanding: b.outstanding })
    const receivedAt = i.received_at ? new Date(i.received_at) : new Date()
    if (isNaN(+receivedAt) || +receivedAt > Date.now() + 5 * 60_000) throw new FouladError("invalid_input", "The payment date cannot be in the future", { reason: "received_at_in_future" })
    const reference = i.reference?.trim() || null
    if (reference) {
      const [dup] = await svc(c).listPaymentRecords({ tenant_id: ctx.tenantId, method: i.method, reference, kind: "payment", reversed_by_id: null }, { take: 1 })
      if (dup) throw new FouladError("conflict", "A payment with this reference is already recorded", { reason: "duplicate_reference", record_id: dup.id, target_id: dup.target_id })
    }
    if (!i.allow_duplicate) {
      const recent = b.records.find((r: any) => r.kind === "payment" && !r.reversed_by_id && r.method === i.method && Math.abs(Number(r.amount) - i.amount) < EPS && Date.now() - +new Date(r.created_at) < 10 * 60_000)
      if (recent) throw new FouladError("conflict", "The same payment was recorded a few minutes ago", { reason: "possible_duplicate", record_id: recent.id })
    }
    const att = i.attachment ? await storeAttachment(c, ctx.tenantId, i.attachment, ctx.actor.id) : null
    let medusa: { payment_id?: string; capture_id?: string } = {}
    if (i.target.type === "order") {
      const paymentId = await offlinePaymentFor(ctx, b, i.amount, i.method)
      // A capture is money in, but it moves the totals a refund or a cancellation of the same order reads: it takes the order's credit lock and the
      // payment key like `orders.refund` does (order-credit-lock.ts), so a cancellation or Medusa's own capture route cannot interleave with it.
      const { result: p } = await withOrderCreditLock(c, ctx.tenantId, i.target.id, () => capturePaymentWorkflow(c).run({ input: { payment_id: paymentId, amount: i.amount, captured_by: ctx.actor.id } }), { extraKeys: [refundLockKey(paymentId)] })
      const captures = ((p as any).captures ?? []).slice().sort((x: any, y: any) => +new Date(y.created_at) - +new Date(x.created_at))
      medusa = { payment_id: paymentId, capture_id: captures[0]?.id }
    } else {
      const bk = b.booking
      const paid = MathBN.add(bk.paid_amount, i.amount)
      await c.resolve(BOOKING_MODULE).updateBookings({ id: bk.id, paid_amount: paid.toString(), payment_status: MathBN.gte(paid, bk.price) ? "paid" : "deposit_paid" })
    }
    const row = await svc(c).createPaymentRecords({
      tenant_id: ctx.tenantId, target_type: i.target.type, target_id: i.target.id, kind: "payment", method: i.method, amount: i.amount, currency_code: b.currency_code,
      received_at: receivedAt, reference, note: i.note?.trim() || null, source: "manual", recorded_by: ctx.actor.id, recorded_by_name: await actorName(c, ctx.actor),
      medusa_payment_id: medusa.payment_id ?? null, medusa_capture_id: medusa.capture_id ?? null, attachment_id: att?.id ?? null, idempotency_key: i.idempotency_key ?? null,
    })
    if (i.target.type === "booking") await bookingEvent(c, ctx, i.target.id, "payment_recorded", { record_id: row.id, amount: String(i.amount), method: i.method, reference })
    const after = await balanceOf(ctx, i.target)
    return { record: recordView(row), balance: balanceView(after) }
  }
  const run = () => withLock(`${i.target.type}:${i.target.id}`, inner)
  if (i.target.type === "booking") return withRefundLock(c, bookingRefundKeys(i.target.id), run)
  // An order's outstanding amount is read from the order's total and its captures and then captured: it races an order amendment, a cancellation
  // and a refund of the same order, so the read-check-capture runs under the canonical order credit lock (the process-local lock stays outside it,
  // the order external-refunds.ts nests them in). Nothing is recorded when the lock is not obtained in time (409 refund_in_progress).
  return withLock(`${i.target.type}:${i.target.id}`, () => withOrderCreditLock(c, ctx.tenantId, i.target.id, inner))
}

export async function recordRefund(ctx: any, i: { target: Target; amount: number; method: OfflineMethod; reference?: string | null; received_at?: string | null; note: string; idempotency_key?: string | null }) {
  const c = ctx.container
  const replayed = async () => {
    if (!i.idempotency_key) return null
    const [prev] = await svc(c).listPaymentRecords({ tenant_id: ctx.tenantId, idempotency_key: i.idempotency_key }, { take: 1 })
    return prev ? { record: recordView(prev), replayed: true } : null
  }
  const early = await replayed()
  if (early) return early
  // Which payment (or reservation) is refunded decides the lock: the same per-payment advisory lock and exact minor-unit
  // check as orders.refund (refund-lock.ts), so offline and online refunds of one payment cannot overrun together.
  const first = await balanceOf(ctx, i.target)
  assertAmount(i.amount, first.currency_code)
  // Medusa refund idempotency key: the caller's own key when given, else a fresh one for this call. A retry with the same
  // caller key replays the refund at Medusa and the provider instead of sending a second one (a refund already made under
  // it is left out of the remaining-amount check below); without a caller key nothing can tell a retry from a new refund.
  const refundKey = `offline-refund:${i.idempotency_key ?? crypto.randomUUID()}`
  // Only money that was received offline can be given back offline (gateway payments refund at the provider).
  const candidate = i.target.type === "order"
    ? first.payments.filter((p: OrderPayment) => p.provider_id === OFFLINE_PROVIDER_ID).find((p: OrderPayment) => refundFitsRemaining(i.amount, p.captured, refundedWithout(p, refundKey), first.currency_code))
    : null
  if (i.target.type === "order" && !candidate) throw new FouladError("conflict", "The refund is more than the money recorded offline for this order", { reason: "exceeds_refundable" })
  const key = refundLockKey(candidate ? candidate.id : `booking:${i.target.id}`)
  // An order refund also takes the order's credit lock (order-credit-lock.ts), so it is serialised with every other credit of the order.
  const locked = <T>(fn: () => Promise<T>) => (i.target.type === "order" ? withOrderCreditLock(c, ctx.tenantId, i.target.id, fn, { extraKeys: [key] }) : withRefundLock(c, key, fn))
  return locked(async () => {
    const again = await replayed()
    if (again) return again
    // Orders rely on the advisory lock alone. A reservation also takes the process-local lock (after the advisory lock, as
    // everywhere) only so its paid amount, which recordPayment updates read-modify-write, is not lost.
    const run = async () => {
      const b = await balanceOf(ctx, i.target)
      let medusa: any = {}
      if (i.target.type === "order") {
        const pay = b.payments.find((p: OrderPayment) => p.id === candidate!.id)
        if (!pay || !refundFitsRemaining(i.amount, pay.captured, refundedWithout(pay, refundKey), b.currency_code)) throw new FouladError("conflict", "The refund is more than the money recorded offline for this order", { reason: "exceeds_refundable" })
        const { result: p } = await refundPaymentWorkflow(c).run({ input: { payment_id: pay.id, amount: i.amount, created_by: ctx.actor.id, note: `Offline refund (${i.method}): ${i.note}`.slice(0, 500), idempotency_key: refundKey } as any })
        medusa = { payment_id: pay.id, refund_id: refundOfKey((p as any).refunds, refundKey)?.id }
      } else {
        const bk = b.booking
        // A rescheduled booking's money moved to the new booking (it keeps a copy of paid_amount): refunding here would give back
        // money the new booking still counts. Refund against the new booking.
        if (bk.status === "rescheduled") throw new FouladError("conflict", "This reservation was rescheduled; record the refund on the new reservation", { reason: "booking_rescheduled", rescheduled_to_id: bk.rescheduled_to_id ?? null })
        if (!refundFitsRemaining(i.amount, Number(bk.paid_amount), 0, b.currency_code)) throw new FouladError("conflict", "The refund is more than the amount paid", { reason: "exceeds_refundable" })
        const paid = MathBN.sub(bk.paid_amount, i.amount)
        await c.resolve(BOOKING_MODULE).updateBookings({ id: bk.id, paid_amount: paid.toString(), payment_status: MathBN.lte(paid, 0) ? "refunded" : "partially_refunded" })
      }
      const row = await svc(c).createPaymentRecords({
        tenant_id: ctx.tenantId, target_type: i.target.type, target_id: i.target.id, kind: "refund", method: i.method, amount: i.amount, currency_code: b.currency_code,
        received_at: i.received_at ? new Date(i.received_at) : new Date(), reference: i.reference?.trim() || null, note: i.note, source: "manual", recorded_by: ctx.actor.id,
        recorded_by_name: await actorName(c, ctx.actor), medusa_payment_id: medusa.payment_id ?? null, medusa_refund_id: medusa.refund_id ?? null, idempotency_key: i.idempotency_key ?? null,
      })
      if (i.target.type === "booking") await bookingEvent(c, ctx, i.target.id, "refund_recorded", { record_id: row.id, amount: String(i.amount), method: i.method })
      return { record: recordView(row), balance: balanceView(await balanceOf(ctx, i.target)) }
    }
    return localLockForBooking(i.target.type, i.target.id, run)
  })
}

export async function reversePayment(ctx: any, recordId: string, reason: string) {
  const c = ctx.container
  const [r] = await svc(c).listPaymentRecords({ id: recordId, tenant_id: ctx.tenantId }, { take: 1 })
  if (!r) throw new FouladError("not_found", "Payment record not found in this business")
  // Same per-payment refund lock as orders.refund and recordRefund (advisory first, then the process-local lock). A record
  // without a linked Medusa payment must never map to one global `sedra:refund:null` key: it is locked by its own id and refused below.
  const lockKey = refundLockKey(r.target_type === "order" ? (r.medusa_payment_id ? String(r.medusa_payment_id) : `record:${r.id}`) : `booking:${r.target_id}`)
  const lockedReversal = <T>(fn: () => Promise<T>) => (r.target_type === "order" ? withOrderCreditLock(c, ctx.tenantId, r.target_id, fn, { extraKeys: [lockKey] }) : withRefundLock(c, lockKey, fn))
  return lockedReversal(() => localLockForBooking(r.target_type, r.target_id, async () => {
    const [cur] = await svc(c).listPaymentRecords({ id: recordId }, { take: 1 })
    if (cur.kind !== "payment") throw new FouladError("conflict", "Only recorded payments can be reversed", { reason: "not_a_payment" })
    if (cur.reversed_by_id) throw new FouladError("conflict", "This payment was already reversed", { reason: "already_reversed", reversal_id: cur.reversed_by_id })
    const target: Target = { type: cur.target_type, id: cur.target_id }
    let medusa: any = {}
    if (target.type === "order") {
      // A reversal corrects a mistaken record: the money was never received, so the order's value stays the same
      // and the amount is owed again. Medusa's refund workflow would add a credit line (lower the order value),
      // so the payment refund and the order transaction are written directly.
      if (!cur.medusa_payment_id) throw new FouladError("conflict", "This payment record is not linked to a payment, so it cannot be reversed", { reason: "payment_not_linked" })
      const reversalKey = `reversal:${cur.id}`
      const pay = (await balanceOf(ctx, target)).payments.find((x: OrderPayment) => x.id === cur.medusa_payment_id)
      // The reversal's own refund (made before a crash, key reversal:<record id>) is left out: the retry replays it at Medusa.
      if (!pay || !refundFitsRemaining(Number(cur.amount), pay.captured, refundedWithout(pay, reversalKey), cur.currency_code)) throw new FouladError("conflict", "This payment can no longer be reversed: part of it was already refunded", { reason: "exceeds_refundable" })
      const p = await c.resolve(Modules.PAYMENT).refundPayment({ payment_id: cur.medusa_payment_id, amount: Number(cur.amount), created_by: ctx.actor.id, note: `Reversal of ${cur.id}: ${reason}`.slice(0, 500), idempotency_key: reversalKey } as any)
      const refunds = [refundOfKey((p as any).refunds, reversalKey)].filter(Boolean)
      // Same reference as Medusa's refund workflow ("refund" + refund id), so a later refund on this payment does not
      // record this one again. The ledger marks it as a reversal; reports exclude it from paid and refunds.
      await c.resolve(Modules.ORDER).addOrderTransactions([{ order_id: target.id, amount: -Number(cur.amount), currency_code: cur.currency_code, reference: "refund", reference_id: refunds[0]?.id }] as any)
      medusa = { payment_id: cur.medusa_payment_id, refund_id: refunds[0]?.id }
    } else {
      const [bk] = await c.resolve(BOOKING_MODULE).listBookings({ id: target.id, tenant_id: ctx.tenantId }, { take: 1 })
      // Same as recordRefund: the money of a rescheduled booking now belongs to the new one.
      if (bk.status === "rescheduled") throw new FouladError("conflict", "This reservation was rescheduled; reverse the payment on the new reservation", { reason: "booking_rescheduled", rescheduled_to_id: bk.rescheduled_to_id ?? null })
      const paid = MathBN.sub(bk.paid_amount, cur.amount)
      if (MathBN.lt(paid, 0)) throw new FouladError("conflict", "The reservation's paid amount is lower than this payment", { reason: "exceeds_refundable" })
      await c.resolve(BOOKING_MODULE).updateBookings({ id: bk.id, paid_amount: paid.toString(), payment_status: MathBN.lte(paid, 0) ? "unpaid" : "deposit_paid" })
    }
    const rev = await svc(c).createPaymentRecords({
      tenant_id: ctx.tenantId, target_type: target.type, target_id: target.id, kind: "reversal", method: cur.method, amount: cur.amount, currency_code: cur.currency_code,
      received_at: new Date(), reference: cur.reference, note: reason, source: "manual", recorded_by: ctx.actor.id, recorded_by_name: await actorName(c, ctx.actor),
      reverses_id: cur.id, medusa_payment_id: medusa.payment_id ?? null, medusa_refund_id: medusa.refund_id ?? null,
    })
    await svc(c).updatePaymentRecords({ id: cur.id, reversed_by_id: rev.id })
    if (target.type === "booking") await bookingEvent(c, ctx, target.id, "payment_record_reversed", { record_id: cur.id, reversal_id: rev.id, reason })
    // (erp/emit is required lazily: it reaches business-profile, which would make an import cycle with the account center.)
    // The ERP fact of a reversal is payment.reversed (receipt cancelled, no credit note), emitted once, only now that the reversal is
    // complete. Never payment.refunded: the refund row above is recognised as a reversal by its note. A failed enqueue never fails the
    // reversal (the catch-up sweep emits it, idempotently, from the reversal record).
    if (target.type === "order") {
      try { await require("./erp/emit").emitPaymentReversed(c, rev.id, null) } catch (e: any) { c.resolve("logger").error(`[erp] payment.reversed enqueue failed for ${rev.id}: ${e?.name ?? "Error"}`) }
    }
    const rows = await ledger(c, ctx.tenantId, target)
    return { reversal: recordsView(rows).find((x) => x.id === rev.id), original: recordsView(rows).find((x) => x.id === cur.id), balance: balanceView(await balanceOf(ctx, target)) }
  }))
}

export async function confirmPayment(ctx: any, recordId: string) {
  const c = ctx.container
  const [r] = await svc(c).listPaymentRecords({ id: recordId, tenant_id: ctx.tenantId }, { take: 1 })
  if (!r) throw new FouladError("not_found", "Payment record not found in this business")
  if (r.kind !== "payment" || r.reversed_by_id) throw new FouladError("conflict", "Only active recorded payments can be confirmed", { reason: "not_confirmable" })
  if (r.confirmed_at) return { record: recordView(r), already_confirmed: true }
  const u = await svc(c).updatePaymentRecords({ id: r.id, confirmed_at: new Date(), confirmed_by: ctx.actor.id })
  return { record: recordView(u) }
}

export async function attachReceipt(ctx: any, recordId: string, a: { data_base64: string; filename?: string }) {
  const c = ctx.container
  const [r] = await svc(c).listPaymentRecords({ id: recordId, tenant_id: ctx.tenantId }, { take: 1 })
  if (!r) throw new FouladError("not_found", "Payment record not found in this business")
  if (r.attachment_id) throw new FouladError("conflict", "This payment already has a receipt", { reason: "attachment_exists" })
  const att = await storeAttachment(c, ctx.tenantId, a, ctx.actor.id)
  const u = await svc(c).updatePaymentRecords({ id: r.id, attachment_id: att.id })
  return { record: recordView(u) }
}

export async function listRecords(ctx: any, f: { target_type?: "order" | "booking"; target_id?: string; method?: string; kind?: string; from?: string; to?: string; unconfirmed?: boolean; limit?: number }) {
  const filters: any = { tenant_id: ctx.tenantId }
  if (f.target_type) filters.target_type = f.target_type
  if (f.target_id) filters.target_id = f.target_id
  if (f.method) filters.method = f.method
  if (f.kind) filters.kind = f.kind
  if (f.from || f.to) filters.received_at = { ...(f.from ? { $gte: new Date(f.from) } : {}), ...(f.to ? { $lt: new Date(f.to) } : {}) }
  if (f.unconfirmed) { filters.confirmed_at = null; filters.kind = "payment"; filters.reversed_by_id = null }
  const rows = await svc(ctx.container).listPaymentRecords(filters, { take: Math.min(f.limit ?? 100, 500), order: { received_at: "DESC" } })
  const linked = rows.flatMap((r: any) => [r.reversed_by_id, r.reverses_id]).filter(Boolean)
  const extra = linked.length ? await svc(ctx.container).listPaymentRecords({ id: linked }, { take: linked.length }) : []
  const byId = new Map([...rows, ...extra].map((r: any) => [r.id, r]))
  return { records: rows.map((r: any) => recordView(r, byId)) }
}

export function balanceView(b: any) {
  return {
    target_type: b.target.type, target_id: b.target.id, currency_code: b.currency_code, total: b.total, ...(b.original_total !== undefined ? { original_total: b.original_total } : {}), paid: b.paid, refunded: b.refunded,
    outstanding: b.outstanding, payment_state: paymentStateOf(b), awaiting_offline_method: b.outstanding > EPS ? b.awaiting_offline_method : null,
  }
}

async function bookingEvent(c: C, ctx: any, bookingId: string, type: string, data: any) {
  await c.resolve(BOOKING_MODULE).createBookingEvents({ tenant_id: ctx.tenantId, booking_id: bookingId, type, actor: `${ctx.actor.type}:${ctx.actor.id}`, data }).catch(() => undefined)
}

/**
 * Sum of reversal amounts per order id (reports exclude reversals from paid and refunds). The sum is an exact decimal
 * STRING (Postgres numeric, never a float): a float sum of many small amounts (0.1 + 0.2 style noise) could flip the
 * `refunded` / `partially_refunded` decision by 1e-16.
 */
export async function reversalsByOrder(c: C, orderIds: string[]) {
  if (!orderIds.length) return new Map<string, string>()
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select target_id, sum(amount::numeric)::text as total from foulad_payment_record where deleted_at is null and kind = 'reversal' and target_type = 'order' and target_id = any(?) group by target_id`, [orderIds])
  return new Map<string, string>(rows.map((r: any) => [r.target_id, String(r.total)]))
}
