import { MathBN } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { MERCHANT_PAYMENTS_MODULE } from "../../modules/merchant-payments"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import {
  CAPTURE_RECONCILE_AFTER_MS, attemptCaptureRecorded, closeAttemptNotCaptured, listOpenCaptureAttempts, readPayment, reconcileCaptureAttempt,
  withPaymentCaptureLock,
} from "./payment-capture-guard"
import { inquireProviderCapture, isGatewayProvider, type CaptureInquiry } from "./payment-capture-inquiry"
import { hasPermission } from "./permissions"

/**
 * Resolving an uncertain capture by people (docs/payments.md, "Uncertain captures"). An attempt the provider could not answer for stays
 * `uncertain` and blocks its payment; this is the only way a person changes that.
 *
 *  - Two people. One with payments.capture_resolve_propose proposes an outcome with evidence; a DIFFERENT team member with
 *    payments.capture_resolve_approve decides. The proposer can never approve, whatever their role, and a business with no second approver
 *    cannot propose (no bypass). AI assistants and integrations can only propose: the proposal waits for a person to accept it (that person
 *    is then the proposer), and approving and rejecting are human-only.
 *  - `captured` needs the provider's own confirmation, asked by Sedra when proposed and again when approved, for the attempt's exact amount.
 *    No document, note or role replaces it. The money is then recorded exactly once; the provider is never asked to capture.
 *  - `not_captured` needs the provider's answer, or, when the provider cannot be asked, independently verified financial evidence (a statement
 *    or portal reference from the proposer and the approver's own verification reference). It is refused when the provider shows the money or
 *    Sedra has recorded the capture. Nothing is captured or retried by it: a later capture is a new, deliberate request.
 *  - Every step is audited (refusals included) and every proposal row is kept.
 */
export type ResolutionOutcome = "captured" | "not_captured"
export type EvidenceSource = "provider_inquiry" | "provider_statement" | "provider_portal" | "bank_statement" | "provider_written_confirmation"
export const EVIDENCE_SOURCES = ["provider_inquiry", "provider_statement", "provider_portal", "bank_statement", "provider_written_confirmation"] as const

const PROPOSE = "payments.capture_resolve_propose" as const
const APPROVE = "payments.capture_resolve_approve" as const

const svc = (c: any) => c.resolve(MERCHANT_PAYMENTS_MODULE) as any

const REFUSALS = {
  human_approver_required: ["forbidden", "Only a signed-in person can decide this, never an AI assistant or an API credential", "لا يمكن البت في هذا إلا من شخص مسجّل الدخول."],
  cannot_approve_own_proposal: ["forbidden", "You proposed this resolution, so you cannot approve it. Another authorised person must check the evidence and decide. Nothing was changed.", "أنت من اقترح هذه المعالجة، لذلك لا يمكنك اعتمادها. يجب أن يراجع الأدلة ويقرر شخص مخوّل آخر."],
  no_independent_approver: ["conflict", "A resolution must be approved by a different person, and this business has no one else who can approve it. Give a second person the permission to approve payment resolutions. Nothing was changed.", "يجب أن يعتمد المعالجةَ شخص آخر، ولا يوجد في نشاطك من يستطيع ذلك. امنح شخصًا ثانيًا صلاحية اعتماد معالجة المدفوعات."],
  provider_confirmation_required: ["conflict", "A capture is recorded only when the payment provider confirms it. The provider does not confirm it now. Nothing was changed.", "لا يُسجَّل التحصيل إلا بتأكيد مزود الدفع، وهو لا يؤكده الآن."],
  provider_shows_capture: ["conflict", "The payment provider shows this money as captured, so it cannot be resolved as not captured. Nothing was changed.", "يُظهر مزود الدفع أن المبلغ محصّل، فلا يمكن اعتباره غير محصّل."],
  capture_recorded: ["conflict", "Sedra has recorded this capture, so it cannot be resolved as not captured. Nothing was changed.", "التحصيل مسجّل في سيدرا، فلا يمكن اعتباره غير محصّل."],
  verification_not_independent: ["conflict", "The approver's verification reference must be their own, not the proposer's evidence reference. Nothing was changed.", "يجب أن يكون مرجع التحقق خاصًا بالمعتمِد، لا مرجع الدليل الذي قدّمه المقترِح."],
  evidence_required: ["conflict", "The provider cannot be asked, so independently verified financial evidence is needed (a statement or portal reference, and the approver's own verification). Nothing was changed.", "تعذّر سؤال المزود، لذا يلزم دليل مالي تم التحقق منه بشكل مستقل."],
} as const
export type ResolutionRefusal = keyof typeof REFUSALS

const refusal = (reason: ResolutionRefusal, details: Record<string, unknown> = {}) => {
  const [status, en, ar] = REFUSALS[reason]
  return new FouladError(status, en, { reason, ...details }, { en, ar })
}

const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) => new FouladError("conflict", message, { reason, ...details })

async function audit(ctx: any, step: "proposed" | "approval_started" | "approved" | "rejected" | "superseded" | "refused", detail: Record<string, unknown>, o: { required?: boolean } = {}) {
  try {
    await ctx.container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: ctx.actor?.type ?? "unknown", actor_id: ctx.actor?.id ?? "unknown", tenant_id: ctx.tenantId, capability: `payments.capture.resolution_${step}`, action_class: "sensitive",
      status: step === "refused" ? "denied" : "success", channel: ctx.channel ?? "app", error: step === "refused" ? String(detail.reason) : null, input_redacted: detail as any,
      result_summary: { approval_id: ctx.approvedExecution?.approvalId ?? null }, duration_ms: 0,
    })
  } catch (e: any) {
    try { ctx.container.resolve("logger")?.error?.(`[sedra] capture resolution audit failed: ${e?.message ?? e}`) } catch { /* no logger */ }
    if (o.required) throw conflict("audit_unavailable", "The decision could not be written to the audit trail. Nothing was changed; try again")
  }
}

async function refuse(ctx: any, reason: ResolutionRefusal, detail: Record<string, unknown>): Promise<never> {
  await audit(ctx, "refused", { reason, ...detail })
  throw refusal(reason, detail)
}

/** The same reference however it is spaced, cased or punctuated. */
const sameReference = (a: string, b: string) => { const n = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""); return n(a) === n(b) }

const view = (r: any) => ({
  resolution_id: r.id, attempt_id: r.attempt_id, payment_id: r.payment_id, outcome: r.outcome, state: r.state, evidence_source: r.evidence_source,
  evidence_reference: r.evidence_reference, evidence_note: r.evidence_note, proposed_by: r.proposed_by, proposed_at: r.proposed_at, proposed_via: r.proposed_via?.type ?? null,
  decided_by: r.decided_by ?? null, decided_at: r.decided_at ?? null, decision_note: r.decision_note ?? null, verification_reference: r.verification_reference ?? null,
  provider_at_proposal: r.provider_check_at_proposal ?? null, provider_at_decision: r.provider_check_at_decision ?? null,
})

const checkView = (x: CaptureInquiry) => ({ state: x.state, provider_ref: x.provider_ref ?? null, detail: x.detail ?? null, captured_amount: x.captured_amount ?? null, at: new Date().toISOString() })

/** Whether a team member other than `excluded` may approve resolutions in this business. */
async function otherApproverExists(c: any, tenantId: string, excluded: Array<string | null | undefined>) {
  const tenants = c.resolve(TENANT_MODULE)
  const [t] = await tenants.listTenants({ id: tenantId }, { take: 1 })
  if (!t) return false
  const out = new Set(excluded)
  const members = await tenants.listTenantMembers({ tenant_id: tenantId, actor_type: "user" }, { take: 500 })
  return members.some((m: any) => !m.vendor_id && !out.has(m.actor_id) && hasPermission({ type: "user", id: m.actor_id, scopes: "*", platformAdmin: false, memberships: { [tenantId]: m.role } } as any, t, APPROVE))
}

/** The AI or integration behind an approved proposal (server-read from the approval), or null for a person's own proposal. */
async function proposedVia(ctx: any) {
  const approvalId = ctx.approvedExecution?.approvalId
  if (!approvalId) return null
  const [apr] = await ctx.container.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id: approvalId }, { take: 1 })
  return { type: String(apr?.requested_by_type ?? "unknown").slice(0, 40), id: String(apr?.requested_by_id ?? "unknown").slice(0, 80), approval_id: String(approvalId).slice(0, 80) }
}

/** An attempt of this business, never another's. */
async function attemptOf(ctx: any, attemptId: string) {
  const [a] = await svc(ctx.container).listPaymentCaptureAttempts({ id: attemptId, tenant_id: ctx.tenantId }, { take: 1 })
  if (!a) throw new FouladError("not_found", "Capture attempt not found in this business", { reason: "attempt_not_found" })
  return a
}

const isOpen = (a: any, now = Date.now()) => a.state === "uncertain" || (a.state === "in_flight" && now - new Date(a.started_at).getTime() >= CAPTURE_RECONCILE_AFTER_MS)

async function locked<T>(ctx: any, paymentId: string, fn: (payment: any) => Promise<T>): Promise<T> {
  const payment = await readPayment(ctx.container, paymentId)
  if (!payment) throw new FouladError("not_found", "Payment not found", { reason: "payment_not_found" })
  return withPaymentCaptureLock(ctx.container, ctx.tenantId, paymentId, payment.order_id, async () => fn((await readPayment(ctx.container, paymentId))!))
}

/** What the evidence and the provider allow for an outcome; refused (and audited) otherwise. Used when proposing and again when approving. */
async function assertOutcomeAllowed(ctx: any, attempt: any, payment: any, outcome: ResolutionOutcome, source: EvidenceSource, check: CaptureInquiry, verification: string | null | "at_proposal") {
  const detail = { attempt_id: attempt.id, payment_id: payment.id, outcome }
  if (outcome === "captured") {
    const exact = check.captured_amount === undefined || MathBN.eq(MathBN.convert(check.captured_amount), MathBN.convert(String(attempt.amount)))
    if (!isGatewayProvider(payment.provider_id) || check.state !== "captured" || !exact) await refuse(ctx, "provider_confirmation_required", detail)
    return
  }
  if (check.state === "captured") await refuse(ctx, "provider_shows_capture", detail)
  if (await attemptCaptureRecorded(ctx.container, attempt)) {
    // Without outside state Sedra's own rows are the whole truth: the open attempt is closed as captured, and nothing is removed.
    if (!isGatewayProvider(payment.provider_id)) await reconcileCaptureAttempt(ctx.container, attempt, { by: `resolution-check:${ctx.actor.id}` })
    await refuse(ctx, "capture_recorded", detail)
  }
  if (check.state === "unknown" && (source === "provider_inquiry" || (verification !== "at_proposal" && !verification))) await refuse(ctx, "evidence_required", detail)
}

export async function proposeCaptureResolution(ctx: any, i: { attempt_id: string; outcome: ResolutionOutcome; evidence_source: EvidenceSource; evidence_reference: string; evidence_note: string }) {
  const c = ctx.container
  const first = await attemptOf(ctx, i.attempt_id)
  return locked(ctx, first.payment_id, async (payment) => {
    const attempt = await attemptOf(ctx, i.attempt_id)
    const [live] = await svc(c).listPaymentCaptureResolutions({ attempt_id: attempt.id, tenant_id: ctx.tenantId, state: ["proposed", "approved"] }, { take: 1 })
    if (live) {
      // The same person sending the same proposal again gets the first one; anything else waits for the decision on it.
      if (live.proposed_by === ctx.actor.id && live.outcome === i.outcome && live.evidence_source === i.evidence_source && live.evidence_reference === i.evidence_reference) return { resolution: view(live), replayed: true }
      throw conflict("resolution_already_proposed", "A resolution of this capture is already waiting for a decision", { resolution_id: live.id })
    }
    if (!isOpen(attempt)) throw conflict("attempt_not_open", "This capture is not waiting for a resolution", { state: attempt.state })
    const via = await proposedVia(ctx)
    if (!(await otherApproverExists(c, ctx.tenantId, [ctx.actor.id, via?.id]))) await refuse(ctx, "no_independent_approver", { attempt_id: attempt.id })
    const check = await inquireProviderCapture(c, payment)
    await assertOutcomeAllowed(ctx, attempt, payment, i.outcome, i.evidence_source, check, "at_proposal")
    const row = await svc(c).createPaymentCaptureResolutions({
      tenant_id: ctx.tenantId, attempt_id: attempt.id, payment_id: payment.id, outcome: i.outcome, state: "proposed", evidence_source: i.evidence_source,
      evidence_reference: i.evidence_reference, evidence_note: i.evidence_note, proposed_by: ctx.actor.id, proposed_via: via, proposed_at: new Date(), provider_check_at_proposal: checkView(check),
    })
    await audit(ctx, "proposed", { resolution_id: row.id, attempt_id: attempt.id, payment_id: payment.id, outcome: i.outcome, evidence_source: i.evidence_source, evidence_reference: i.evidence_reference, provider_state: check.state })
    return { resolution: view(row), replayed: false }
  })
}

async function resolutionOf(ctx: any, id: string) {
  const [r] = await svc(ctx.container).listPaymentCaptureResolutions({ id, tenant_id: ctx.tenantId }, { take: 1 })
  if (!r) throw new FouladError("not_found", "Resolution not found in this business", { reason: "resolution_not_found" })
  return r
}

const decided = (r: any) => conflict("resolution_already_decided", `This resolution is already ${r.state}`, { state: r.state })

export async function approveCaptureResolution(ctx: any, i: { resolution_id: string; note: string; verification_reference?: string | null }) {
  const c = ctx.container
  const first = await resolutionOf(ctx, i.resolution_id)
  // A signed-in team member acting directly: never a machine, never a run that a proposal's approval carries.
  if (ctx.actor.type !== "user" || ctx.approvedExecution || !ctx.actor.memberships?.[ctx.tenantId]) await refuse(ctx, "human_approver_required", { resolution_id: first.id })
  return locked(ctx, first.payment_id, async (payment) => {
    const r = await resolutionOf(ctx, i.resolution_id)
    if (r.state === "approved" && r.decided_by === ctx.actor.id) return { resolution: view(r), replayed: true }
    if (r.state !== "proposed") throw decided(r)
    if (ctx.actor.id === r.proposed_by || ctx.actor.id === r.proposed_via?.id) await refuse(ctx, "cannot_approve_own_proposal", { resolution_id: r.id })
    const attempt = await attemptOf(ctx, r.attempt_id)
    const verification = i.verification_reference?.trim() || null
    if (verification && sameReference(verification, r.evidence_reference)) await refuse(ctx, "verification_not_independent", { resolution_id: r.id })
    const finish = async (check: CaptureInquiry | null) => {
      const u = await svc(c).updatePaymentCaptureResolutions({ id: r.id, state: "approved", decided_by: ctx.actor.id, decided_at: new Date(), decision_note: i.note, verification_reference: verification, provider_check_at_decision: check ? checkView(check) : null })
      await audit(ctx, "approved", { resolution_id: r.id, attempt_id: attempt.id, payment_id: payment.id, outcome: r.outcome, proposed_by: r.proposed_by, verification_reference: verification, provider_state: check?.state ?? "already_resolved" })
      return { resolution: view(u), replayed: false }
    }
    if (!["in_flight", "uncertain"].includes(attempt.state)) {
      // An earlier approval that stopped after closing the attempt is finished; so is a `captured` the provider has since confirmed by itself.
      if ((r.outcome === "captured" && attempt.state === "succeeded") || (r.outcome === "not_captured" && attempt.resolution === `resolved_not_captured:${r.id}`)) return finish(null)
      await svc(c).updatePaymentCaptureResolutions({ id: r.id, state: "superseded", decided_by: ctx.actor.id, decided_at: new Date() })
      await audit(ctx, "superseded", { resolution_id: r.id, attempt_id: attempt.id, attempt_state: attempt.state })
      throw conflict("attempt_already_resolved", "This capture was resolved in the meantime. Nothing was changed", { state: attempt.state })
    }
    const check = await inquireProviderCapture(c, payment)
    await assertOutcomeAllowed(ctx, attempt, payment, r.outcome, r.evidence_source, check, verification)
    // The decision is on record before it takes effect: without its audit row nothing is changed.
    await audit(ctx, "approval_started", { resolution_id: r.id, attempt_id: attempt.id, payment_id: payment.id, outcome: r.outcome, proposed_by: r.proposed_by, verification_reference: verification, provider_state: check.state }, { required: true })
    if (r.outcome === "captured") {
      const done = await reconcileCaptureAttempt(c, attempt, { by: `resolution:${r.id}`, inquiry: check })
      if (done !== "succeeded") throw conflict("capture_not_recorded", "The provider confirms the capture but it could not be recorded. Nothing was resolved; try again", { resolution_id: r.id })
    } else {
      await closeAttemptNotCaptured(c, attempt, `resolved_not_captured:${r.id}`)
    }
    return finish(check)
  })
}

/** Rejecting (or withdrawing one's own proposal) changes nothing about the payment: the attempt stays open. */
export async function rejectCaptureResolution(ctx: any, i: { resolution_id: string; note: string }) {
  const c = ctx.container
  const first = await resolutionOf(ctx, i.resolution_id)
  if (ctx.actor.type !== "user" || ctx.approvedExecution) await refuse(ctx, "human_approver_required", { resolution_id: first.id })
  const [t] = await c.resolve(TENANT_MODULE).listTenants({ id: ctx.tenantId }, { take: 1 })
  const withdraws = first.proposed_by === ctx.actor.id && hasPermission(ctx.actor, t, PROPOSE)
  if (!withdraws && !hasPermission(ctx.actor, t, APPROVE)) throw new FouladError("forbidden", `You do not have the "${APPROVE}" permission in this business`, { reason: "missing_permission", permission: APPROVE })
  return locked(ctx, first.payment_id, async () => {
    const r = await resolutionOf(ctx, i.resolution_id)
    if (r.state === "rejected" && r.decided_by === ctx.actor.id) return { resolution: view(r), replayed: true }
    if (r.state !== "proposed") throw decided(r)
    const u = await svc(c).updatePaymentCaptureResolutions({ id: r.id, state: "rejected", decided_by: ctx.actor.id, decided_at: new Date(), decision_note: i.note })
    await audit(ctx, "rejected", { resolution_id: r.id, attempt_id: r.attempt_id, payment_id: r.payment_id, withdrawn: withdraws })
    return { resolution: view(u), replayed: false }
  })
}

/** Open captures of the business with their proposals, oldest first. Read-only. */
export async function listCaptureResolutions(ctx: any, limit = 50) {
  const c = ctx.container
  const open = await listOpenCaptureAttempts(c, ctx.tenantId, limit)
  const rows = open.length ? await svc(c).listPaymentCaptureResolutions({ tenant_id: ctx.tenantId, attempt_id: open.map((a: any) => a.attempt_id) }, { order: { proposed_at: "ASC" }, take: 1000 }) : []
  return { open_captures: open.map((a: any) => ({ ...a, resolutions: rows.filter((r: any) => r.attempt_id === a.attempt_id).map(view) })) }
}
