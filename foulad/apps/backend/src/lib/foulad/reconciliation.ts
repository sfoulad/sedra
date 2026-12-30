import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { gatewayOf, redact } from "./gateways"
import { accountById, credentialsOf, lastReturn } from "./gateway-runtime"
import { nextOffsetCursor } from "./paging"
import { listOpenCaptureAttempts } from "./payment-capture-guard"
import { classifyMismatch, sumAmounts } from "./reconciliation-classify"
import { paidSessionMessage, reconciliationOf, verifyCapture } from "./paid-session"

/**
 * Payment reconciliation: compares what Sedra recorded for each gateway payment of a business with what the
 * provider reports now (status, captured and refunded amounts). Read-only; it never changes a payment.
 */
type C = any

/** Gateway payments of the business in the period, newest first: the rows reconcile() checks. */
const GATEWAY_PAYMENTS = `from payment p
      where p.deleted_at is null and p.provider_id like 'pp\\_%\\_sedra' escape '\\' and p.provider_id <> 'pp_sedra_sandbox'
        and p.data->>'tenant_id' = ? and p.created_at >= ? and p.created_at < ?`

/**
 * Payment sessions the provider reports as captured but that never became a Sedra payment: the shopper paid and the cart
 * was never completed (browser closed, return lost). Sedra holds no order and no capture for them, and `reconcile`
 * above only sees `payment` rows, so without this they are invisible. READ ONLY: the provider is asked the same
 * server-side question as at checkout (never browser data), nothing is captured, completed or refunded here. A person
 * resolves each one: complete the cart so `authorizePayment` re-verifies and captures it, or refund it in the provider's
 * portal. Sessions younger than `GRACE_MS` are skipped (the shopper may still be on the return page).
 */
const GRACE_MS = 15 * 60_000
const MAX_UNFINISHED = 25
export async function paidWithoutOrder(c: C, tenantId: string, o: { from: Date; to: Date; now?: Date }) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const before = new Date((o.now ?? new Date()).getTime() - GRACE_MS)
  const to = o.to < before ? o.to : before
  const { rows } = await pg.raw(
    `select ps.id, ps.provider_id, ps.amount::text as amount, ps.currency_code, ps.data, ps.created_at, ps.payment_collection_id,
            (select cpc.cart_id from cart_payment_collection cpc where cpc.payment_collection_id = ps.payment_collection_id and cpc.deleted_at is null limit 1) as cart_id
       from payment_session ps
      where ps.deleted_at is null and ps.provider_id like 'pp\\_%\\_sedra' escape '\\' and ps.provider_id <> 'pp_sedra_sandbox' and ps.provider_id <> 'pp_offline_sedra'
        and ps.data->>'tenant_id' = ? and ps.created_at >= ? and ps.created_at < ?
        and not exists (select 1 from payment p where p.payment_session_id = ps.id and p.deleted_at is null)
      order by ps.created_at desc, ps.id desc limit ?`, [tenantId, o.from.toISOString(), to.toISOString(), MAX_UNFINISHED])
  const items: any[] = []
  for (const r of rows) {
    const d = r.data ?? {}
    const gw = gatewayOf(d.gateway)
    if (!gw || !d.account_id || !d.provider_ref) continue
    try {
      const a = await accountById(c, d.account_id)
      if (a.tenant_id !== tenantId) continue
      const s = await gw.fetchStatus(credentialsOf(a), a.mode, d.provider_ref, { reference: d.reference ?? r.id, returned: await lastReturn(c, tenantId, a.id, d.reference ?? r.id), extra: d })
      if (s.status !== "captured") continue
      // The same strict rule as the completion action (paid-session.ts): the list and the action cannot disagree.
      const blocked = verifyCapture({ id: r.id, amount: Number(r.amount), currency_code: r.currency_code, data: d }, s)
      const amount_matches = !blocked
      const recon = await reconciliationOf(c, tenantId, a.id, r.id)
      items.push({
        result: "paid_without_order", session_id: r.id, cart_id: r.cart_id ?? null, gateway: d.gateway, mode: a.mode, provider_ref: d.provider_ref,
        amount: Number(r.amount), currency_code: r.currency_code, created_at: r.created_at, provider: { status: s.status, captured: s.captured ?? null, raw_status: s.raw_status ?? null },
        amount_matches, action: amount_matches ? "complete_cart_or_refund_in_provider_portal" : "review_amount_mismatch_in_provider_portal",
        // Additive: a person can complete it with payments.paid_session.complete (approval); a blocked attempt stays visible here.
        complete_with: "payments.paid_session.complete",
        ...(blocked ? { blocked: { reason: blocked.reason, message: paidSessionMessage(blocked.reason) } } : {}),
        ...(recon ? { reconciliation: recon } : {}),
      })
    } catch (e: any) {
      items.push({ result: "provider_unavailable", session_id: r.id, cart_id: r.cart_id ?? null, gateway: d.gateway ?? null, error: redact(String(e?.message ?? e)).slice(0, 200) })
    }
  }
  return items
}

/**
 * Paged (additive): `offset` (from the opaque `cursor`) skips rows; `count` is every gateway payment in the period
 * and `next_cursor` is null on the last page. `summary` covers the returned page. Without a cursor the first page is
 * exactly what the endpoint returned before paging existed.
 */
export async function reconcile(c: C, tenantId: string, o: { from: Date; to: Date; limit: number; offset?: number }) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const offset = o.offset ?? 0
  const binds = [tenantId, o.from.toISOString(), o.to.toISOString()]
  const [{ rows }, { rows: [cnt] }] = await Promise.all([pg.raw(
    `select p.id, p.provider_id, p.amount::text as amount, p.currency_code, p.data, p.created_at, p.canceled_at,
            coalesce((select sum(x.amount) from capture x where x.payment_id = p.id and x.deleted_at is null), 0)::text as captured,
            coalesce((select sum(r.amount) from refund r where r.payment_id = p.id and r.deleted_at is null and r.status <> 'failed'), 0)::text as refunded
        ${GATEWAY_PAYMENTS}
      order by p.created_at desc, p.id desc limit ? offset ?`, [...binds, o.limit, offset]),
    pg.raw(`select count(*)::int as n ${GATEWAY_PAYMENTS}`, binds)])
  const items: any[] = []
  for (const r of rows) {
    const d = r.data ?? {}
    const sedra = { captured: Number(r.captured), refunded: Number(r.refunded), canceled: !!r.canceled_at }
    const base = { payment_id: r.id, provider_id: r.provider_id, gateway: d.gateway ?? null, mode: d.mode ?? null, provider_ref: d.provider_ref ?? null, currency_code: r.currency_code, amount: Number(r.amount), created_at: r.created_at, sedra }
    const gw = gatewayOf(d.gateway)
    if (!gw || !d.account_id || !d.provider_ref) { items.push({ ...base, result: "not_checkable" }); continue }
    try {
      const a = await accountById(c, d.account_id)
      if (a.tenant_id !== tenantId) { items.push({ ...base, result: "not_checkable" }); continue }
      const creds = credentialsOf(a)
      const s = await gw.fetchStatus(creds, a.mode, d.provider_ref, { reference: d.reference, returned: await lastReturn(c, tenantId, a.id, d.reference), extra: d })
      // When the payment lookup does not report refunds (Tap's charge object, BENEFIT), each refund Sedra sent is
      // looked up on its own where the provider allows it; otherwise refunds are reported as not checkable.
      let refunded: number | null = s.refunded ?? null
      let refunds_source = refunded === null ? "not_reported" : "payment"
      if (refunded === null && gw.fetchRefund && Array.isArray(d.refunds) && d.refunds.length) {
        const parts: unknown[] = []
        for (const x of d.refunds) {
          const rf = await gw.fetchRefund(creds, a.mode, d.provider_ref, x.ref)
          if (rf.status === "refunded") parts.push(rf.amount ?? x.amount ?? 0)
        }
        refunded = Number(sumAmounts(parts))
        refunds_source = "refund_lookup"
      } else if (refunded === null && !(Array.isArray(d.refunds) && d.refunds.length)) {
        refunded = 0
        refunds_source = "none_sent"
      }
      const provider = { status: s.status, captured: s.captured ?? 0, refunded, refunds_source, raw_status: s.raw_status ?? null }
      // Exact decimals (reconciliation-classify.ts). Additive: a mismatch also says what differs and which existing human step resolves it.
      const verdict = classifyMismatch({ captured: r.captured, refunded: r.refunded }, provider)
      items.push({ ...base, provider, result: verdict.matched ? "matched" : "mismatch", ...(verdict.matched ? {} : { mismatch_kinds: verdict.kinds, next_steps: verdict.next_steps }) })
    } catch (e: any) {
      items.push({ ...base, result: "provider_unavailable", error: redact(String(e?.message ?? e)).slice(0, 200) })
    }
  }
  const count = (k: string) => items.filter((i) => i.result === k).length
  return {
    period: { from: o.from.toISOString(), to: o.to.toISOString() },
    description: "Each gateway payment compared with the provider's own records. Merchant money; never Sedra revenue. Sandbox payments are test data.",
    summary: { checked: items.length, matched: count("matched"), mismatched: count("mismatch"), provider_unavailable: count("provider_unavailable"), not_checkable: count("not_checkable") },
    items,
    // First page only (it is not paged): captured at the provider with no Sedra payment. See paidWithoutOrder.
    ...(offset === 0 ? { paid_without_order: await paidWithoutOrder(c, tenantId, { from: o.from, to: o.to }) } : {}),
    // First page only, additive, read-only: captures still being confirmed with the provider (payment-capture-guard.ts), for a person to review.
    ...(offset === 0 ? { open_captures: await listOpenCaptureAttempts(c, tenantId) } : {}),
    count: Number(cnt?.n ?? 0),
    next_cursor: nextOffsetCursor(offset, rows.length, Number(cnt?.n ?? 0)),
  }
}
