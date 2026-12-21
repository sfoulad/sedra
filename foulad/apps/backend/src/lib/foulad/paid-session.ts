import { ContainerRegistrationKeys, Modules, getVariantAvailability } from "@medusajs/framework/utils"
import { completeCartWorkflow } from "@medusajs/medusa/core-flows"
import { FouladError } from "./errors"
import { gatewayOf, redact } from "./gateways"
import { accountById, credentialsOf, lastReturn, recordEvent, sessionEvents } from "./gateway-runtime"
import { snapshotOfCart } from "./checkout-confirmation"
import { currencyDecimals } from "./money-precision"
import { setOrderMetadataKey } from "./order-metadata"
import { withLock } from "./onboarding/kv"
import { TenantScope } from "./scope"

/**
 * Paid without order (owner decision 2026-12-21, PR 376). A gateway payment session the provider reports as captured, whose
 * cart never became an order, is completed by a PERSON's approved action, once, only when everything still holds:
 *  - provider (re-read server side, never browser data): status exactly `captured`, amount and captured equal to the session
 *    amount, same currency, same provider reference;
 *  - tenant: the session, its payment account and the cart's sales channel all belong to the business;
 *  - checkout details: the cart as STORED (read only, never refreshed: a refresh reprices and can delete the payment session)
 *    still carries the session amount as its total and as its payment collection amount, in the same currency;
 *  - stock: every inventory-tracked line is available in its quantity.
 * Anything else records a visible reconciliation_required event (stable reason, English and Arabic text) and refuses.
 * Nothing here captures, charges or refunds; prices, tax and quantities are never changed. The order itself is placed by
 * completeCartWorkflow, so its validate hook (assertCartMayComplete: sandbox rule, never-published storefront exception for a
 * paid cart, commercial lock, delivery address, sign-in, delivery option) still runs.
 */
type C = any

export type PaidSessionReason =
  | "provider_unconfirmed" | "amount_mismatch" | "currency_mismatch" | "cart_changed" | "stock_unavailable" | "completion_refused"

type Msg = { en: string; ar: string }
const MESSAGE: Record<PaidSessionReason, Msg> = {
  provider_unconfirmed: { en: "The payment provider does not confirm this payment as captured. Nothing was ordered or charged again.", ar: "مزود الدفع لا يؤكد أن هذه الدفعة مُحصّلة. لم يُنشأ طلب ولم يُخصم أي مبلغ مرة أخرى." },
  amount_mismatch: { en: "The amount captured at the provider differs from the payment session. Review it with the provider before anything is ordered.", ar: "المبلغ المحصّل لدى المزود يختلف عن جلسة الدفع. راجعه مع المزود قبل إنشاء أي طلب." },
  currency_mismatch: { en: "The currency of the captured payment differs from the checkout. Review it with the provider before anything is ordered.", ar: "عملة الدفعة المحصّلة تختلف عن عملة الطلب. راجعها مع المزود قبل إنشاء أي طلب." },
  cart_changed: { en: "The cart no longer matches what was paid (total, payment amount, items or currency). Prices, tax and quantities were not changed.", ar: "السلة لم تعد تطابق ما تم دفعه (الإجمالي أو مبلغ الدفع أو المنتجات أو العملة). لم تتغير الأسعار أو الضريبة أو الكميات." },
  stock_unavailable: { en: "Stock is no longer available for the paid items. Restock or refund the customer through the approved refund path.", ar: "المخزون لم يعد متوفرا للمنتجات المدفوعة. أعد التزويد أو استرد المبلغ للعميل عبر مسار الاسترداد المعتمد." },
  completion_refused: { en: "Order completion was refused by a checkout rule. Fix the cause, then complete it again.", ar: "رفضت إحدى قواعد الدفع إنشاء الطلب. عالج السبب ثم أكمله مرة أخرى." },
}
export const paidSessionMessage = (r: PaidSessionReason): Msg => MESSAGE[r]

const near = (a: number, b: number) => Math.abs(a - b) <= 0.0005
const money = (v: unknown, cur: string) => Number(v ?? NaN).toFixed(currencyDecimals(cur))

export type SessionRow = { id: string; provider_id?: string; amount: any; currency_code: string; data: any }
export type Blocked = { reason: PaidSessionReason; details: Record<string, unknown> }

/**
 * The strict rule of checkout's authorizePayment, applied to what the provider reports now. null: the payment is confirmed
 * as captured for exactly this session. `refunded` and `partially_refunded` are NOT accepted here (checkout would treat
 * them as paid; recording an order for money already returned is not safe).
 */
export function verifyCapture(session: SessionRow, s: any): Blocked | null {
  const data = session.data ?? {}
  if (s?.status !== "captured") return { reason: "provider_unconfirmed", details: { provider_status: s?.status ?? null, raw_status: s?.raw_status ?? null } }
  if (s.provider_ref && String(s.provider_ref) !== String(data.provider_ref)) return { reason: "provider_unconfirmed", details: { provider_status: s.status, provider_ref_matches: false } }
  const expected = Number(session.amount)
  if (String(s.currency ?? "").toLowerCase() !== String(session.currency_code).toLowerCase()) {
    return { reason: "currency_mismatch", details: { expected: String(session.currency_code).toLowerCase(), provider: s.currency ?? null } }
  }
  const finite = (v: unknown) => Number.isFinite(Number(v)) && Number(v) > 0
  if (!finite(s.amount) || !finite(s.captured) || !near(Number(s.amount), expected) || !near(Number(s.captured), expected)) {
    return { reason: "amount_mismatch", details: { expected, provider_amount: s.amount ?? null, provider_captured: s.captured ?? null } }
  }
  return null
}

/** The payment account of a session, checked to belong to the business (another business's account reads as not found). */
export async function accountOfSession(c: C, tenantId: string, session: SessionRow) {
  const d = session.data ?? {}
  if (!gatewayOf(d.gateway) || !d.account_id || !d.provider_ref) throw new FouladError("conflict", "This payment session cannot be checked with a provider")
  const account = await accountById(c, d.account_id)
  if (account.tenant_id !== tenantId) throw new FouladError("not_found", "Payment session not found")
  return account
}

/** Reads the provider for a session (same server-side question as checkout). Throws when the provider cannot be reached. */
export async function providerStatusOf(c: C, account: any, session: SessionRow) {
  const d = session.data ?? {}
  return gatewayOf(d.gateway)!.fetchStatus(credentialsOf(account), account.mode, d.provider_ref, { reference: d.reference ?? session.id, returned: await lastReturn(c, account.tenant_id, account.id, d.reference ?? session.id), extra: d })
}

const CART_FIELDS = [
  "id", "currency_code", "sales_channel_id", "completed_at", "total", "subtotal", "discount_total", "tax_total", "shipping_total",
  "items.id", "items.title", "items.variant_id", "items.quantity", "items.unit_price", "items.total", "items.variant.manage_inventory", "items.variant.allow_backorder",
  "shipping_methods.id", "shipping_methods.shipping_option_id", "shipping_methods.name", "shipping_methods.amount", "promotions.code",
  "payment_collection.amount", "payment_collection.currency_code",
]

export async function cartIdOfSession(c: C, paymentCollectionId: string): Promise<string | null> {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select cart_id from cart_payment_collection where payment_collection_id = ? and deleted_at is null limit 1`, [paymentCollectionId])
  return rows[0]?.cart_id ?? null
}

export async function orderIdOfCart(c: C, cartId: string): Promise<string | null> {
  const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
  return (data as any[])[0]?.order_id ?? null
}

/** The stored cart against what was paid and against stock. READ ONLY (no refresh, nothing written). */
export async function checkCart(c: C, tenantId: string, cartId: string | null, session: SessionRow): Promise<Blocked | null> {
  if (!cartId) return { reason: "cart_changed", details: { cause: "cart_missing" } }
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({ entity: "cart", fields: CART_FIELDS, filters: { id: cartId } })
  const cart = (data as any[])[0]
  if (!cart) return { reason: "cart_changed", details: { cause: "cart_missing" } }
  if (!cart.sales_channel_id || (await TenantScope.tenantOfSalesChannel(c, cart.sales_channel_id)) !== tenantId) throw new FouladError("not_found", "Payment session not found")
  const cur = String(session.currency_code).toLowerCase()
  if (String(cart.currency_code ?? "").toLowerCase() !== cur || String(cart.payment_collection?.currency_code ?? cur).toLowerCase() !== cur) {
    return { reason: "currency_mismatch", details: { expected: cur, cart: cart.currency_code ?? null, payment_collection: cart.payment_collection?.currency_code ?? null } }
  }
  const paid = money(session.amount, cur)
  const items: any[] = cart.items ?? []
  if (!items.length) return { reason: "cart_changed", details: { cause: "no_items" } }
  if (money(cart.total, cur) !== paid || cart.payment_collection?.amount == null || money(cart.payment_collection.amount, cur) !== paid) {
    return { reason: "cart_changed", details: { cause: "total_differs", paid, cart_total: money(cart.total, cur), payment_collection_amount: cart.payment_collection?.amount == null ? null : money(cart.payment_collection.amount, cur) } }
  }
  const ids = [...new Set(items.filter((i) => i.variant_id && i.variant?.manage_inventory && !i.variant?.allow_backorder).map((i) => i.variant_id))] as string[]
  let availability: Record<string, { availability: number | null }> = {}
  if (ids.length && cart.sales_channel_id) availability = await getVariantAvailability(query, { variant_ids: ids, sales_channel_id: cart.sales_channel_id })
  const unavailable = snapshotOfCart(cart, availability).unavailable
  if (unavailable.length) return { reason: "stock_unavailable", details: { lines: unavailable } }
  return null
}

export type Assessment =
  | { state: "already_completed"; session_id: string; cart_id: string; order_id: string }
  | { state: "completable"; session_id: string; cart_id: string; amount: number; currency_code: string; account: any }
  | { state: "blocked"; session_id: string; cart_id: string | null; reason: PaidSessionReason; message: Msg; details: Record<string, unknown>; account: any | null }

/** Everything that must hold before the order is placed. Read only: safe for a preview. Another business's session is 404. */
export async function assessPaidSession(c: C, tenantId: string, sessionId: string): Promise<Assessment> {
  const payment = c.resolve(Modules.PAYMENT)
  const [session] = await payment.listPaymentSessions({ id: sessionId }, { take: 1 })
  const gatewaySession = session && /^pp_.+_sedra$/.test(String(session.provider_id)) && session.provider_id !== "pp_offline_sedra"
  if (!session || session.data?.tenant_id !== tenantId || !gatewaySession) throw new FouladError("not_found", "Payment session not found")
  const row: SessionRow = { id: session.id, provider_id: session.provider_id, amount: Number(session.amount), currency_code: String(session.currency_code).toLowerCase(), data: session.data }
  const cartId = await cartIdOfSession(c, session.payment_collection_id)
  if (cartId) {
    const orderId = await orderIdOfCart(c, cartId)
    if (orderId) return { state: "already_completed", session_id: session.id, cart_id: cartId, order_id: orderId }
  }
  const [recorded] = await payment.listPayments({ payment_session_id: session.id }, { take: 1, select: ["id"] })
  if (recorded) throw new FouladError("conflict", "A payment is already recorded for this session; nothing to complete", { reason: "payment_already_recorded" })
  const account = await accountOfSession(c, tenantId, row)
  let blocked: Blocked | null = null
  try {
    blocked = verifyCapture(row, await providerStatusOf(c, account, row))
  } catch (e: any) {
    blocked = { reason: "provider_unconfirmed", details: { provider_status: null, error: redact(String(e?.message ?? e)).slice(0, 200) } }
  }
  if (!blocked) blocked = await checkCart(c, tenantId, cartId, row)
  if (blocked) return { state: "blocked", session_id: session.id, cart_id: cartId, reason: blocked.reason, message: MESSAGE[blocked.reason], details: blocked.details, account }
  return { state: "completable", session_id: session.id, cart_id: cartId!, amount: row.amount, currency_code: row.currency_code, account }
}

/** The latest reconciliation_required record of a session (what finance.reconciliation shows next to the item), or null. */
export async function reconciliationOf(c: C, tenantId: string, accountId: string, sessionId: string) {
  const [e] = await sessionEvents(c, tenantId, accountId, sessionId, ["reconciliation_required"], 1)
  return e ? { state: "reconciliation_required" as const, reason: e.detail?.reason ?? null, message: e.detail?.message ?? null, since: e.created_at } : null
}

/** Records the blocked state once per (reason, details): a repeat of the same outcome adds no row. A person resolves it. */
export async function recordReconciliationRequired(c: C, account: any, sessionId: string, cartId: string | null, reason: PaidSessionReason, details: Record<string, unknown>, message: Msg = MESSAGE[reason]) {
  if (!account) return
  const detailsKey = JSON.stringify(details)
  const [last] = await sessionEvents(c, account.tenant_id, account.id, sessionId, ["reconciliation_required"], 1)
  if (last?.detail?.reason === reason && JSON.stringify(last.detail?.details) === detailsKey) return
  await recordEvent(c, account, "reconciliation_required", { session_id: sessionId, cart_id: cartId, reason, message, details })
}

const blockedError = (a: Extract<Assessment, { state: "blocked" }>) =>
  new FouladError("conflict", `${a.message.en} Reason: ${a.reason}`, { reason: a.reason, session_id: a.session_id, cart_id: a.cart_id, details: a.details, state: "reconciliation_required" }, a.message)

/**
 * Completes the order for a captured payment session: exactly once (a repeat returns the same order and does nothing),
 * through completeCartWorkflow only. Never captures, never refunds, never retries. Runs only from an approved capability.
 */
export async function completePaidSession(c: C, tenantId: string, sessionId: string, by: { type: string; id: string }) {
  const first = await assessPaidSession(c, tenantId, sessionId)
  if (first.state === "already_completed") return { completed: false, already_completed: true, session_id: sessionId, order_id: first.order_id }
  if (first.state === "blocked") {
    await recordReconciliationRequired(c, first.account, first.session_id, first.cart_id, first.reason, first.details)
    throw blockedError(first)
  }
  return withLock(c, `checkout-complete:${first.cart_id}`, async () => {
    // Re-assessed under the cart's lock (the same key the storefront completion guard holds): a concurrent completion wins, we replay it.
    const a = await assessPaidSession(c, tenantId, sessionId)
    if (a.state === "already_completed") return { completed: false, already_completed: true, session_id: sessionId, order_id: a.order_id }
    if (a.state === "blocked") {
      await recordReconciliationRequired(c, a.account, a.session_id, a.cart_id, a.reason, a.details)
      throw blockedError(a)
    }
    try {
      await completeCartWorkflow(c).run({ input: { id: a.cart_id } })
    } catch (e: any) {
      // A rule refused before the payment was authorized (the hook runs first): nothing was captured or refunded here.
      const m = redact(String(e?.message ?? e)).slice(0, 240)
      const orderId = await orderIdOfCart(c, a.cart_id).catch(() => null)
      if (orderId) return { completed: false, already_completed: true, session_id: sessionId, order_id: orderId }
      const refusal = /Reason: ([a-z0-9_]+)/i.exec(m)?.[1] ?? null
      const details = { refusal, message: m }
      await recordReconciliationRequired(c, a.account, a.session_id, a.cart_id, "completion_refused", details)
      throw blockedError({ state: "blocked", session_id: a.session_id, cart_id: a.cart_id, reason: "completion_refused", message: MESSAGE.completion_refused, details, account: a.account })
    }
    const orderId = await orderIdOfCart(c, a.cart_id)
    if (!orderId) throw new FouladError("internal", "The order was not created; the payment was not changed")
    const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order", fields: ["id", "display_id", "total", "currency_code"], filters: { id: orderId } })
    const order = (data as any[])[0]
    const matches = money(order?.total, a.currency_code) === money(a.amount, a.currency_code)
    await setOrderMetadataKey(c, orderId, "paid_session_recovery", { session_id: a.session_id, completed_by: `${by.type}:${by.id}`, completed_at: new Date().toISOString(), paid_amount: money(a.amount, a.currency_code), currency_code: a.currency_code }).catch(() => undefined)
    if (a.account) await recordEvent(c, a.account, "order_completed_from_paid_session", { session_id: a.session_id, cart_id: a.cart_id, order_id: orderId, completed_by: `${by.type}:${by.id}`, total_matches_paid: matches }).catch(() => undefined)
    return { completed: true, already_completed: false, session_id: sessionId, order_id: orderId, display_id: order?.display_id ?? null, total: money(order?.total, a.currency_code), currency_code: a.currency_code, total_matches_paid: matches }
  }, 30)
}
