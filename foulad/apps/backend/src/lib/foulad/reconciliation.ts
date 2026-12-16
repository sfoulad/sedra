import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { gatewayOf, redact } from "./gateways"
import { accountById, credentialsOf, lastReturn } from "./gateway-runtime"
import { nextOffsetCursor } from "./paging"

/**
 * Payment reconciliation: compares what Sedra recorded for each gateway payment of a business with what the
 * provider reports now (status, captured and refunded amounts). Read-only; it never changes a payment.
 */
type C = any
const near = (a: number, b: number) => Math.abs(a - b) < 0.0005

/** Gateway payments of the business in the period, newest first: the rows reconcile() checks. */
const GATEWAY_PAYMENTS = `from payment p
      where p.deleted_at is null and p.provider_id like 'pp\\_%\\_sedra' escape '\\' and p.provider_id <> 'pp_sedra_sandbox'
        and p.data->>'tenant_id' = ? and p.created_at >= ? and p.created_at < ?`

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
        refunded = 0
        for (const x of d.refunds) {
          const rf = await gw.fetchRefund(creds, a.mode, d.provider_ref, x.ref)
          if (rf.status === "refunded") refunded += Number(rf.amount ?? x.amount ?? 0)
        }
        refunds_source = "refund_lookup"
      } else if (refunded === null && !(Array.isArray(d.refunds) && d.refunds.length)) {
        refunded = 0
        refunds_source = "none_sent"
      }
      const provider = { status: s.status, captured: s.captured ?? 0, refunded, refunds_source, raw_status: s.raw_status ?? null }
      const match = near(provider.captured, sedra.captured) && (refunded === null || near(refunded, sedra.refunded))
      items.push({ ...base, provider, result: match ? "matched" : "mismatch" })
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
    count: Number(cnt?.n ?? 0),
    next_cursor: nextOffsetCursor(offset, rows.length, Number(cnt?.n ?? 0)),
  }
}
