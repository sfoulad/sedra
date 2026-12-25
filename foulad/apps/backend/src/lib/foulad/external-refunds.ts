import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { withOrderCreditLock } from "./order-credit-lock"
import { neutralizeMarker, provenanceOf, refusalError, refusalFor, withProvenance, type ConfirmRefusalReason, type RefundProvenance } from "./external-refund-guard"
import { hasPermission } from "./permissions"
import { buildExternalRefundKey, verifyExternalRefundKey } from "./external-refund-key"
import { gatewayOf, redact } from "./gateways"
import { accountById, credentialsOf } from "./gateway-runtime"
import {
  EPS, EXTERNAL_REFUND_KEY_PREFIX, actorName, assertAmount, balanceOf, balanceView, recordView, svc, withLock, type OrderPayment,
} from "./offline-payments"

/**
 * Refunds completed OUTSIDE Sedra (for example in BENEFIT's merchant portal), recorded as a distinct, audited operation.
 * Nothing here ever asks a provider to move money: the provider is only READ (fetchRefund, where the adapter has it).
 *
 * - The ledger row (foulad_payment_record, kind "refund") carries: method = provider id, reference = the provider's refund
 *   reference, note = the merchant's confirmation / proof note, medusa_payment_id = the gateway payment it belongs to.
 * - source external_pending: NOT confirmed. No Medusa refund exists, so order totals and ERP are untouched. It reserves
 *   its amount against over-refunding and is listed by finance.reconciliation until a person confirms it.
 * - source external_verified (the provider confirmed the refund by reference and amount) or external_confirmed (a person
 *   with the confirm permission checked it): the refund is recorded against the payment through Medusa's refund workflow
 *   with a key the gateway provider treats as record-only, so the order shows it and the existing payment.refunded ERP
 *   event (deterministic id from the refund row) follows the normal outbox path.
 * - Independent confirmation: the person who recorded the refund, or who proposed it (an AI proposal runs as the approving
 *   person), can never confirm it; a different signed-in person with payments.refund_external_confirm must
 *   (external-refund-guard.ts). The proposer is kept in a server-written marker at the end of the note. A business with no
 *   other person who can confirm is refused with no_independent_confirmer; there is no bypass. The provider-verified path
 *   (the provider confirms by reference and amount, source external_verified) needs no person and is unchanged.
 * - (tenant, provider, reference) is unique (idempotency_key), so a refund is recorded once.
 */
export const EXTERNAL_PROVIDERS = ["benefit", "tap", "credimax"] as const
export type ExternalProvider = (typeof EXTERNAL_PROVIDERS)[number]

const keyOf = (provider: string, reference: string) => `extref:${provider}:${reference}`
const providerOfPayment = (p: OrderPayment) => /^pp_(tap|credimax|benefit)(-sandbox)?_sedra$/.exec(p.provider_id)?.[1] ?? null

/** Pending external refunds of an order reserve their amount per payment. */
async function pendingRows(c: any, tenantId: string, orderId?: string) {
  return svc(c).listPaymentRecords({ tenant_id: tenantId, kind: "refund", source: "external_pending", ...(orderId ? { target_id: orderId } : {}) }, { take: 500, order: { created_at: "ASC" } })
}

/** Reads the provider's own record of the refund. verified | mismatch (provider says otherwise) | unverifiable (cannot be asked). */
export async function verifyWithGateway(gw: any, lookup: () => Promise<{ creds: Record<string, string>; mode: any }>, providerRef: string, reference: string, amount: number, currency?: string): Promise<{ result: "verified" | "mismatch" | "unverifiable"; detail?: string }> {
  if (!gw?.fetchRefund) return { result: "unverifiable", detail: "provider_lookup_not_available" }
  try {
    const { creds, mode } = await lookup()
    const r: any = await gw.fetchRefund(creds, mode, providerRef, reference)
    const sameCurrency = !currency || !r?.currency || String(r.currency).toUpperCase() === currency.toUpperCase()
    if (r?.status === "refunded" && r.amount != null && Math.abs(Number(r.amount) - amount) < EPS && sameCurrency) return { result: "verified" }
    if ((r?.status === "refunded" && r.amount != null) || r?.status === "failed") return { result: "mismatch", detail: `provider_reports_${r.status}` }
    return { result: "unverifiable", detail: "provider_status_unknown" }
  } catch (e: any) {
    return { result: "unverifiable", detail: redact(String(e?.message ?? e)).slice(0, 120) }
  }
}

export async function verifyAtProvider(c: any, tenantId: string, payment: any, reference: string, amount: number, currency?: string) {
  const d = payment?.data ?? {}
  if (!d.account_id || !d.provider_ref) return { result: "unverifiable" as const, detail: "provider_lookup_not_available" }
  return verifyWithGateway(gatewayOf(d.gateway), async () => {
    const a = await accountById(c, d.account_id)
    if (a.tenant_id !== tenantId) throw new Error("account_not_in_business")
    return { creds: credentialsOf(a), mode: a.mode }
  }, d.provider_ref, reference, amount, currency)
}

async function paymentRows(c: any, ids: string[]) {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select id, provider_id, data from payment where id = any(?) and deleted_at is null`, [ids])
  return rows as any[]
}

/** Refundable on one payment: captured minus every refund (gateway and offline) minus pending external refunds. */
function refundable(pay: OrderPayment, pending: any[]) {
  const reserved = pending.filter((r) => r.medusa_payment_id === pay.id).reduce((s, r) => s + Number(r.amount), 0)
  return pay.captured - pay.refunded - reserved
}

/** The approval behind an approved execution (the AI or integration that proposed the record), or null for a direct person. */
async function proposerOf(ctx: any): Promise<RefundProvenance | null> {
  const approvalId = ctx.approvedExecution?.approvalId
  if (!approvalId) return null
  const [apr] = await ctx.container.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id: approvalId }, { take: 1 })
  return { type: String(apr?.requested_by_type ?? "unknown").slice(0, 40), id: String(apr?.requested_by_id ?? "unknown").slice(0, 80), approval_id: String(approvalId).slice(0, 80) }
}

export async function recordExternalRefund(ctx: any, i: { order_id: string; provider: ExternalProvider; provider_refund_reference: string; amount: number; currency_code: string; confirmation_note: string; refunded_at?: string | null; idempotency_key?: string | null }) {
  const c = ctx.container
  const reference = i.provider_refund_reference.trim()
  const replayOf = async () => {
    const [prev] = await svc(c).listPaymentRecords({ tenant_id: ctx.tenantId, idempotency_key: keyOf(i.provider, reference) }, { take: 1 })
    if (!prev) return null
    if (prev.target_id === i.order_id && Math.abs(Number(prev.amount) - i.amount) < EPS) return { record: recordView(prev), replayed: true }
    throw new FouladError("conflict", "A refund with this provider reference is already recorded", { reason: "duplicate_reference", record_id: prev.id })
  }
  // The provider lookup is a network call: it runs BEFORE the order credit lock (a slow provider must not hold a lock holder slot and a
  // connection). It is read-only and only judges the provider's own record, never the cap. The payment it was made for is remembered; if
  // the payment chosen under the lock differs (another credit moved first), the lookup is repeated for that payment under the lock.
  const pre = await (async () => {
    try {
      if (await replayOf()) return null
      const b = await balanceOf(ctx, { type: "order", id: i.order_id })
      const pending = await pendingRows(c, ctx.tenantId, i.order_id)
      const pay = b.payments.filter((p: OrderPayment) => !p.canceled && providerOfPayment(p) === i.provider && p.captured > EPS).find((p: OrderPayment) => refundable(p, pending) >= i.amount - EPS)
      if (!pay) return null
      const [full] = await paymentRows(c, [pay.id])
      return { payId: pay.id, check: await verifyAtProvider(c, ctx.tenantId, full, reference, i.amount, i.currency_code) }
    } catch { return null } // every refusal is raised again, in order, under the lock
  })()
  return withLock(`order:${i.order_id}`, () => withOrderCreditLock(c, ctx.tenantId, i.order_id, async () => {
    const again = await replayOf()
    if (again) return again
    const b = await balanceOf(ctx, { type: "order", id: i.order_id }) // not_found for an order of another business
    assertAmount(i.amount, b.currency_code)
    if (i.currency_code.toLowerCase() !== String(b.currency_code).toLowerCase()) throw new FouladError("invalid_input", "The refund currency does not match the order", { reason: "currency_mismatch" })
    const pending = await pendingRows(c, ctx.tenantId, i.order_id)
    const mine = b.payments.filter((p: OrderPayment) => !p.canceled && providerOfPayment(p) === i.provider && p.captured > EPS)
    if (!mine.length) throw new FouladError("conflict", `The order has no captured ${i.provider} payment`, { reason: "no_matching_payment" })
    const pay = mine.find((p: OrderPayment) => refundable(p, pending) >= i.amount - EPS)
    if (!pay) throw new FouladError("conflict", "The refund is more than what is still refundable on the payment (captured minus all refunds, including pending ones)", { reason: "exceeds_refundable" })
    const check = pre && pre.payId === pay.id ? pre.check : await verifyAtProvider(c, ctx.tenantId, (await paymentRows(c, [pay.id]))[0], reference, i.amount, i.currency_code)
    if (check.result === "mismatch") throw new FouladError("conflict", "The provider reports a different refund for this reference", { reason: "provider_mismatch", detail: check.detail })
    const row = await svc(c).createPaymentRecords({
      tenant_id: ctx.tenantId, target_type: "order", target_id: i.order_id, kind: "refund", method: i.provider, amount: i.amount, currency_code: b.currency_code,
      received_at: i.refunded_at ? new Date(i.refunded_at) : new Date(), reference, note: withProvenance(i.confirmation_note.trim(), await proposerOf(ctx)), source: "external_pending",
      recorded_by: ctx.actor.id, recorded_by_name: await actorName(c, ctx.actor), medusa_payment_id: pay.id, idempotency_key: keyOf(i.provider, reference),
    })
    if (check.result === "verified") return apply(ctx, row, "external_verified")
    return { record: recordView(row), status: "pending_reconciliation", balance: balanceView(b) }
  }))
}

/** Whether someone other than the recorder and the proposer is a person who may confirm provider refunds in this business. */
async function otherConfirmerExists(c: any, tenantId: string, row: any) {
  const tenants = c.resolve(TENANT_MODULE)
  const [t] = await tenants.listTenants({ id: tenantId }, { take: 1 })
  if (!t) return false
  const excluded = new Set([row.recorded_by, provenanceOf(row.note)?.id])
  const members = await tenants.listTenantMembers({ tenant_id: tenantId, actor_type: "user" }, { take: 500 })
  return members.some((m: any) => !m.vendor_id && !excluded.has(m.actor_id) && hasPermission({ type: "user", id: m.actor_id, scopes: "*", platformAdmin: false, memberships: { [tenantId]: m.role } } as any, t, "payments.refund_external_confirm"))
}

/** Audited, append-only refusal row: actor, business, record, reason. No secrets (ids and a reason only). */
async function auditRefusal(ctx: any, recordId: string, reason: ConfirmRefusalReason, row: any) {
  try {
    await ctx.container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: ctx.actor?.type ?? "unknown", actor_id: ctx.actor?.id ?? "unknown", tenant_id: ctx.tenantId, capability: "payments.refund_external_confirm", action_class: "sensitive", status: "denied",
      channel: ctx.channel ?? "app", error: reason, input_redacted: { record_id: recordId },
      result_summary: { refused: true, reason, record_id: recordId, recorded_by: row?.recorded_by ?? null, requested_by: provenanceOf(row?.note)?.id ?? null, approval_id: ctx.approvedExecution?.approvalId ?? null }, duration_ms: 0,
    })
  } catch (e: any) {
    try { ctx.container.resolve("logger")?.error?.(`[sedra] external refund refusal audit failed: ${e?.message ?? e}`) } catch { /* no logger */ }
  }
}

/**
 * Confirms a pending external refund (a person's check of the provider portal or statement) and records it against the payment.
 * The confirmer must be a signed-in person other than the recorder and the proposer. The check runs inside the order lock on the
 * freshly read row, on every path (direct call and approved execution run this same handler).
 */
export async function confirmExternalRefund(ctx: any, recordId: string, note: string) {
  const c = ctx.container
  const [r] = await svc(c).listPaymentRecords({ id: recordId, tenant_id: ctx.tenantId }, { take: 1 })
  if (!r || r.kind !== "refund" || !String(r.source).startsWith("external_")) throw new FouladError("not_found", "External refund record not found in this business")
  return withLock(`order:${r.target_id}`, () => withOrderCreditLock(c, ctx.tenantId, r.target_id, async () => {
    const [cur] = await svc(c).listPaymentRecords({ id: recordId, tenant_id: ctx.tenantId }, { take: 1 })
    if (!cur) throw new FouladError("not_found", "External refund record not found in this business")
    if (cur.source !== "external_pending") return { record: recordView(cur), already_confirmed: true }
    const refusal = await refusalFor(ctx.actor, cur, () => otherConfirmerExists(c, ctx.tenantId, cur))
    if (refusal) {
      await auditRefusal(ctx, recordId, refusal, cur)
      throw refusalError(refusal, { record_id: recordId })
    }
    return apply(ctx, { ...cur, note: `${cur.note} | Confirmed: ${neutralizeMarker(note.trim())}`.slice(0, 1000) }, "external_confirmed")
  }))
}

async function apply(ctx: any, row: any, source: "external_verified" | "external_confirmed") {
  const c = ctx.container
  // Medusa refunds nothing on a canceled order (it can be cancelled while this waits for the order lock): refuse with a stable reason.
  const { rows: [order] } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select canceled_at from "order" where id = ? and deleted_at is null`, [row.target_id])
  if (order?.canceled_at) throw new FouladError("conflict", "This order was canceled", { reason: "order_canceled", record_id: row.id })
  const b = await balanceOf(ctx, { type: "order", id: row.target_id })
  const pay = b.payments.find((p: OrderPayment) => p.id === row.medusa_payment_id && !p.canceled)
  const others = (await pendingRows(c, ctx.tenantId, row.target_id)).filter((x: any) => x.id !== row.id)
  if (!pay || refundable(pay, others) < Number(row.amount) - EPS) throw new FouladError("conflict", "The refund is more than what is still refundable on the payment", { reason: "exceeds_refundable", record_id: row.id })
  // The record-only key is signed (HMAC) and bound to the payment session reference: the gateway provider verifies it.
  const [payRow] = await paymentRows(c, [pay.id])
  const paymentRef = String(payRow?.data?.reference ?? "")
  if (!paymentRef) throw new FouladError("conflict", "The payment has no gateway session to record against", { reason: "payment_not_gateway", record_id: row.id })
  const key = buildExternalRefundKey({ tenantId: ctx.tenantId, provider: row.method, reference: row.reference, paymentRef })
  await refundPaymentWorkflow(c).run({ input: { payment_id: pay.id, amount: Number(row.amount), created_by: ctx.actor.id, idempotency_key: key, note: `External ${row.method} refund ${row.reference}`.slice(0, 500) } as any })
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select id from refund where payment_id = ? and idempotency_key = ? and deleted_at is null limit 1`, [pay.id, key])
  const u = await svc(c).updatePaymentRecords({ id: row.id, source, note: row.note, confirmed_at: new Date(), confirmed_by: ctx.actor.id, medusa_refund_id: rows[0]?.id ?? null })
  return { record: recordView(u), status: "recorded", balance: balanceView(await balanceOf(ctx, { type: "order", id: row.target_id })) }
}

/** Pending external refunds of the business, for finance.reconciliation. */
export async function pendingExternalRefunds(c: any, tenantId: string) {
  return (await pendingRows(c, tenantId)).map((r: any) => recordView(r))
}

/**
 * The confirmed external refund behind a Medusa refund row (its idempotency key is the external-refund key), for the ERP
 * credit-note enrichment. null for any other refund. `confirmed: false` while the ledger row is still pending (the refund row
 * is created first, the row is updated right after), so the caller waits and the catch-up sweep retries.
 */
export async function externalRefundOfMedusaRefund(c: any, tenantId: string, paymentId: string, refund: { id: string; idempotency_key?: string | null }) {
  if (!refund.idempotency_key?.startsWith(EXTERNAL_REFUND_KEY_PREFIX)) return null
  // An invalid marker is never read as external (the gateway provider refuses such a key before any refund is made).
  const [payRow] = await paymentRows(c, [paymentId])
  const signed = verifyExternalRefundKey(refund.idempotency_key, { tenantId, paymentRef: payRow?.data?.reference })
  if (!signed) return null
  const rows = await svc(c).listPaymentRecords({ tenant_id: tenantId, kind: "refund", medusa_payment_id: paymentId }, { take: 500 })
  const row = rows.find((r: any) => r.medusa_refund_id === refund.id) ?? rows.find((r: any) => r.reference === signed.reference && r.method === signed.provider)
  if (!row) return { found: false as const }
  const confirmed = row.source === "external_verified" || row.source === "external_confirmed"
  return {
    found: true as const, confirmed,
    info: confirmed ? { provider: String(row.method), provider_refund_reference: String(row.reference), confirmed_at: new Date(row.confirmed_at).toISOString(), confirmation_source: row.source === "external_verified" ? ("provider_verified" as const) : ("person_confirmed" as const) } : null,
  }
}
