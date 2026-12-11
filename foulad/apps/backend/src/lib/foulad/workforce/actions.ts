import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { WORKFORCE_MODULE } from "../../../modules/workforce"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { FouladError } from "../errors"
import { stableHash } from "../keys"
import { redactDeep } from "../redact"
import { NOOR_EDITABLE } from "./marketing-editables"

/**
 * The shared prepared-action lifecycle (every specialist, every round). A skill puts `prepared` actions on its advice; when the
 * notification is sent they are bound to one server-side record each (foulad_workforce_action) whose id and state travel with the
 * payload. The record, not the app, is the truth: it survives leaving the screen, restarts and other devices.
 *
 *   prepared -> executing -> executed | failed (retry until expiry) | awaiting_approval -> executed | declined | expired
 *
 * Execution (workforce.actions.run) is people only, claims the record with one compare-and-set update (two devices or two taps
 * never run it twice), then runs the stored capability and input verbatim as that person through the normal capability pipeline,
 * so permissions, approvals, step-up and audit are unchanged. Nothing here executes anything on its own.
 */
export const ACTION_TTL_MS = 7 * 864e5
/** An action claimed but never finished (a crashed request) is claimable again after this long. */
export const CLAIM_STALE_MS = 2 * 60_000
const svc = (c: any) => c.resolve(WORKFORCE_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const iso = (d: any) => (d ? new Date(d).toISOString() : null)

export type ActionState = "prepared" | "executing" | "awaiting_approval" | "executed" | "failed" | "declined" | "expired"

/**
 * Text a person may rewrite before running a prepared action (a customer reminder, a follow-up, a task's wording). Declared per
 * capability here, in code, so a stored action can never be edited into something else: only these top-level string fields of the
 * stored input, within these lengths. Nothing else in the input (order, amounts, prices, ids) can be changed by an edit.
 */
type EditableDef = { max: number; min: number; label: { en: string; ar: string }; /** Starts empty and must be filled by the person before the action can run; never pre-filled by Sedra. */ required?: true; /** With `required`: only enforced when the stored input carries the field (one capability serves several prepared actions). */ when_present?: true; /** Typed check on top of the length. */ format?: "date_not_future" | "reference" }
export const EDITABLE_FIELDS: Record<string, Record<string, EditableDef>> = {
  ...NOOR_EDITABLE,
  "support.conversations.create": {
    subject: { min: 3, max: 140, label: { en: "Subject", ar: "الموضوع" } },
    text: { min: 1, max: 4000, label: { en: "Message", ar: "الرسالة" } },
  },
  // Maryam (support): the person reads and edits the words before running. Ids, statuses, decisions and amounts cannot be edited.
  "support.messages.send": {
    text: { min: 1, max: 4000, label: { en: "Message to the customer", ar: "الرسالة إلى العميل" } },
  },
  "support.conversations.update": {
    reason: { min: 3, max: 300, label: { en: "Reason", ar: "السبب" } },
  },
  "support.conversations.escalate": {
    reason: { min: 3, max: 300, label: { en: "Reason for asking Sedra support", ar: "سبب طلب دعم سيدرا" } },
  },
  "orders.customer_requests.decide": {
    reason: { min: 3, max: 500, label: { en: "Reason for the decision", ar: "سبب القرار" } },
  },
  "orders.refund": {
    note: { min: 3, max: 500, label: { en: "Refund note", ar: "ملاحظة الاسترداد" } },
  },
  "memory.assignments.save": {
    title: { min: 1, max: 160, label: { en: "Title", ar: "العنوان" } },
    detail: { min: 0, max: 1500, label: { en: "Details", ar: "التفاصيل" } },
  },
  // Required fields: facts only the person can supply. They are prepared EMPTY and the action refuses to run until they are filled.
  "finance.vat.close_period": {
    return_reference: { min: 3, max: 64, required: true, format: "reference", label: { en: "NBR filing reference", ar: "مرجع التقديم لدى الهيئة" } },
  },
  "finance.bank.clear": {
    date: { min: 10, max: 10, required: true, format: "date_not_future", label: { en: "Bank statement date (YYYY-MM-DD)", ar: "تاريخ كشف الحساب البنكي (YYYY-MM-DD)" } },
  },
}
/** The editable fields of one stored action: allowed for its capability and present as text in its input. */
export function editableOf(capability: string, input: any) {
  const allowed = EDITABLE_FIELDS[capability] ?? {}
  return Object.entries(allowed).filter(([f]) => typeof input?.[f] === "string").map(([field, d]) => ({ field, label: d.label, min: d.min, max: d.max, ...(d.required ? { required: true, empty: String(input[field]).trim() === "" } : {}), ...(d.format ? { format: d.format } : {}) }))
}
/** Filing reference rule (contract: workforce-finance-controller.md section 2): starts with a letter or digit; then letters, digits, space and . _ / - only; 3 to 64 characters. A colon is NOT accepted. */
export const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9 ._\/-]{2,63}$/
/** A bank statement date is never older than this many years before today (business time): a typo such as 2016 for 2026 is refused. */
export const STATEMENT_MAX_AGE_YEARS = 5
/** A calendar date (YYYY-MM-DD) that is real and not after today in Bahrain (UTC+3); `now` is passed in so the check is testable. */
export function isPastOrToday(v: string, now: Date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const d = new Date(`${v}T00:00:00Z`)
  if (Number.isNaN(+d) || d.toISOString().slice(0, 10) !== v) return false
  return v <= new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 10)
}
/** The earliest accepted statement date: the same calendar day STATEMENT_MAX_AGE_YEARS years ago in Bahrain (29 Feb moves to 1 Mar). */
export function earliestStatementDate(now: Date) {
  const t = new Date(now.getTime() + 3 * 3600_000)
  return new Date(Date.UTC(t.getUTCFullYear() - STATEMENT_MAX_AGE_YEARS, t.getUTCMonth(), t.getUTCDate())).toISOString().slice(0, 10)
}
/**
 * Applies a person's edits to the stored input; anything outside the declared fields, lengths or formats is refused, never trimmed
 * silently. A required field that is still empty after the edits refuses the run (400 edit_required) whether or not any edit was sent.
 */
export function applyEdits(capability: string, input: Record<string, any>, edits: Record<string, unknown> | undefined, now: Date = new Date()) {
  const allowed = EDITABLE_FIELDS[capability] ?? {}
  const merged = { ...input }
  for (const [field, value] of Object.entries(edits ?? {})) {
    const d = allowed[field]
    if (!d || typeof input[field] !== "string") throw new FouladError("invalid_input", `The field "${field}" cannot be edited on this action`, { reason: "edit_not_allowed", field })
    if (typeof value !== "string") throw new FouladError("invalid_input", `The field "${field}" must be text`, { reason: "edit_invalid", field })
    const t = value.trim()
    if (t.length < d.min) throw new FouladError("invalid_input", `The field "${field}" is too short`, { reason: "edit_too_short", field, min: d.min })
    if (t.length > d.max) throw new FouladError("invalid_input", `The field "${field}" is too long`, { reason: "edit_too_long", field, max: d.max })
    if (d.format === "date_not_future" && !isPastOrToday(t, now)) throw new FouladError("invalid_input", `The field "${field}" must be a real date (YYYY-MM-DD) that is not in the future`, { reason: "edit_invalid", field })
    if (d.format === "date_not_future" && t < earliestStatementDate(now)) throw new FouladError("invalid_input", `The field "${field}" cannot be more than ${STATEMENT_MAX_AGE_YEARS} years in the past`, { reason: "edit_invalid", field })
    if (d.format === "reference" && !REFERENCE.test(t)) throw new FouladError("invalid_input", `The field "${field}" must be 3 to 64 letters, digits, spaces or . _ / -`, { reason: "edit_invalid", field })
    merged[field] = t
  }
  for (const [field, d] of Object.entries(allowed)) {
    // A required field that is missing from the stored input altogether is refused the same way as an empty one (the capability's own schema would refuse it too).
    if (d.required && !(d.when_present && typeof input[field] !== "string") && String(typeof merged[field] === "string" ? merged[field] : "").trim() === "") throw new FouladError("invalid_input", `Fill in "${field}" before running this action`, { reason: "edit_required", field })
  }
  return merged
}

/** The shape the apps read (in the notification and from workforce.actions.get). */
export function actionView(r: any) {
  return {
    id: r.id, kind: r.kind, state: r.status as ActionState, label: r.label, preview: r.preview, capability: r.capability,
    requires_approval: !!r.requires_approval, expires_at: iso(r.expires_at), executed_at: iso(r.executed_at), executed_by: r.executed_by ?? null,
    approval_id: r.approval_id ?? null, result: r.result ?? null, error_reason: r.error_reason ?? null, closed_reason: r.closed_reason ?? null, attempts: r.attempts ?? 0,
    episode_id: r.episode_id ?? null, editable: editableOf(r.capability, r.input),
  }
}

/** The compact form embedded in a notification: the app refreshes the rest with workforce.actions.get. */
const inPayload = (r: any, p: any) => ({
  id: r.id, kind: r.kind, state: r.status, label: p.label, preview: p.preview, capability: p.capability, input: p.input,
  requires_approval: !!p.requires_approval, expires_at: iso(r.expires_at), editable: editableOf(p.capability, p.input), ...(p.target ? { target: p.target } : {}),
})

/**
 * Rebuilds a notice's data with server ids, state and expiry on every prepared action (advice[].prepared and the flat
 * prepared_actions stay consistent). `rowFor` returns the record for one prepared action: the database in production, a fixed
 * row for the published examples (which is why this part is pure).
 */
export async function rebuildPrepared(data: Record<string, any>, rowFor: (adviceIndex: number, p: any) => Promise<any> | any) {
  if (!Array.isArray(data?.advice) || !data.advice.some((a: any) => a?.prepared?.length)) return data
  const flat: any[] = []
  const advice: any[] = []
  for (let i = 0; i < data.advice.length; i++) {
    const a = data.advice[i]
    if (!a?.prepared?.length) { advice.push(a); continue }
    const bound: any[] = []
    for (const p of a.prepared.slice(0, 2)) {
      const out = inPayload(await rowFor(i, p), p)
      bound.push(out)
      flat.push({ ...out, advice_index: i })
    }
    advice.push({ ...a, prepared: bound })
  }
  return { ...data, advice, prepared_actions: flat }
}

/** Binds the prepared actions in a notice's data to server records (idempotent per business, skill, episode, kind and input). */
export async function bindPrepared(c: any, info: { tenant_id: string; skill_key: string; specialist: string; episode_ids?: string[]; now: Date }, data: Record<string, any>) {
  const s = svc(c)
  const aligned = info.episode_ids && info.episode_ids.length === data?.advice?.length
  return rebuildPrepared(data, async (i, p) => {
    const episode = aligned ? info.episode_ids![i] : info.episode_ids?.length === 1 ? info.episode_ids[0] : null
    const dedupe_key = `${info.skill_key}:${episode ?? "-"}:${p.id}:${stableHash({ c: p.capability, i: p.input }).slice(0, 24)}`
    let [row] = await s.listWorkforceActions({ tenant_id: info.tenant_id, dedupe_key }, { take: 1 })
    if (row) return row
    try {
      return await s.createWorkforceActions({
        tenant_id: info.tenant_id, skill_key: info.skill_key, specialist: info.specialist, kind: String(p.id).slice(0, 60), dedupe_key, episode_id: episode,
        capability: p.capability, input: p.input ?? {}, label: p.label, preview: p.preview, requires_approval: !!p.requires_approval,
        status: "prepared", expires_at: new Date(info.now.getTime() + ACTION_TTL_MS),
      })
    } catch {
      // A parallel worker prepared the same action: the unique index decided, so read the winner.
      ;[row] = await s.listWorkforceActions({ tenant_id: info.tenant_id, dedupe_key }, { take: 1 })
      if (!row) throw new FouladError("internal", "Could not prepare the action")
      return row
    }
  })
}

/** Moves records whose truth changed without a request (expiry, the approval's outcome) and returns them fresh. */
export async function reconcile(c: any, tenantId: string, ids: string[], now = new Date()) {
  const s = svc(c)
  const list: any[] = await s.listWorkforceActions({ tenant_id: tenantId, id: ids }, { take: ids.length })
  const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
  const out: any[] = []
  for (const r of list) {
    let patch: Record<string, unknown> | null = null
    if (r.status === "awaiting_approval" && r.approval_id) {
      const [ap] = await gov.listApprovalRequests({ id: r.approval_id, tenant_id: tenantId }, { take: 1 })
      if (ap?.status === "approved" || ap?.status === "executed") patch = { status: "executed", executed_at: ap.decided_at ?? now, executed_by: ap.decided_by ? `user:${ap.decided_by}` : null, result: { status: "approved", approval_id: ap.id } }
      else if (ap?.status === "rejected") patch = { status: "declined", closed_reason: "approval_rejected" }
      else if (ap?.status === "expired") patch = { status: "expired", closed_reason: "approval_expired" }
      else if (ap?.status === "failed") patch = { status: "failed", error_reason: "approved_action_failed" }
    } else if ((r.status === "prepared" || r.status === "failed") && new Date(r.expires_at).getTime() <= now.getTime()) patch = { status: "expired", closed_reason: "expired" }
    if (patch) { await s.updateWorkforceActions({ id: r.id, ...patch }); out.push({ ...r, ...patch }) } else out.push(r)
  }
  return out
}

/** Expires the unrun actions of episodes whose condition cleared (they would act on something that is no longer true). */
export async function closeForEpisodes(c: any, tenantId: string, episodeIds: string[]) {
  if (!episodeIds.length) return 0
  const r = await pg(c).raw(
    `update foulad_workforce_action set status = 'expired', closed_reason = 'condition_cleared', updated_at = now() where tenant_id = ? and episode_id = any(?) and status in ('prepared', 'failed') and deleted_at is null returning id`,
    [tenantId, episodeIds])
  return (r.rows ?? []).length
}

/**
 * Runs one prepared action for the signed-in person. Duplicate protection: the claim is a single conditional UPDATE, so a second
 * device, a second tap or a retry after a lost response either gets the original outcome (already executed or waiting for
 * approval) or a clear conflict (in progress, expired, declined). A failure leaves the action retryable until it expires.
 */
export async function executeAction(c: any, actor: { type: string; id: string }, tenantId: string, id: string, invoke: (req: any) => Promise<any>, now = new Date(), edits?: Record<string, unknown>) {
  if (actor.type !== "user") throw new FouladError("forbidden", "Prepared actions are run by a person", { reason: "human_only" })
  const s = svc(c)
  const [first] = await reconcile(c, tenantId, [id], now)
  if (!first) throw new FouladError("not_found", "That action does not exist for this business", { reason: "action_not_found" })
  const done = (r: any, extra: Record<string, unknown> = {}) => ({ action: actionView(r), ...extra })
  if (first.status === "executed") return done(first, { already_executed: true })
  if (first.status === "awaiting_approval") return done(first, { already_requested: true })
  if (first.status === "declined") throw new FouladError("conflict", "The approval for this action was declined", { reason: "action_declined", action: actionView(first) })
  if (first.status === "expired") throw new FouladError("conflict", "This action has expired and is no longer offered", { reason: "action_expired", closed_reason: first.closed_reason ?? "expired", action: actionView(first) })

  // Edits are checked before the claim, so a refused edit never uses up an attempt.
  const edited = applyEdits(first.capability, first.input ?? {}, edits, now)
  const claim = await pg(c).raw(
    `update foulad_workforce_action set status = 'executing', claimed_at = now(), attempts = attempts + 1, error_reason = null, updated_at = now()
      where id = ? and tenant_id = ? and deleted_at is null and expires_at > now()
        and (status in ('prepared', 'failed') or (status = 'executing' and claimed_at < now() - (? || ' milliseconds')::interval)) returning *`,
    [id, tenantId, String(CLAIM_STALE_MS)])
  const row = claim.rows?.[0]
  if (!row) {
    const [now2] = await reconcile(c, tenantId, [id], now)
    if (now2?.status === "executed") return done(now2, { already_executed: true })
    if (now2?.status === "awaiting_approval") return done(now2, { already_requested: true })
    if (now2?.status === "expired") throw new FouladError("conflict", "This action has expired and is no longer offered", { reason: "action_expired", action: actionView(now2) })
    throw new FouladError("conflict", "This action is already being run", { reason: "action_in_progress", action: actionView(now2 ?? first) })
  }

  // The person's wording is kept on the record, so a retry or another device shows what was actually sent.
  if (edits && Object.keys(edits).length) { await s.updateWorkforceActions({ id: row.id, input: edited }); row.input = edited }
  let res: any
  try {
    res = await invoke({ capability: row.capability, tenant: tenantId, input: row.input, idempotency_key: `wfa:${row.id}:${row.attempts}`, reason: String((row.label as any)?.en ?? row.kind).slice(0, 200) })
  } catch (e: any) {
    res = { ok: false, error: { code: e?.code ?? "internal", message: String(e?.message ?? "failed").slice(0, 200), details: e?.details } }
  }
  if (res?.ok && res.status === "pending_approval") {
    const updated = await s.updateWorkforceActions({ id: row.id, status: "awaiting_approval", approval_id: res.approval_id ?? null, result: { status: "pending_approval", audit_id: res.meta?.audit_id ?? null } })
    return done({ ...row, ...updated, status: "awaiting_approval", approval_id: res.approval_id ?? null }, { approval_id: res.approval_id ?? null })
  }
  if (res?.ok) {
    const out = JSON.stringify(redactDeep(res.data ?? null))
    const patch = { status: "executed", executed_at: now, executed_by: `${actor.type}:${actor.id}`, result: { status: res.status, audit_id: res.meta?.audit_id ?? null, ...(out && out.length <= 3000 ? { output: JSON.parse(out) } : {}) } }
    await s.updateWorkforceActions({ id: row.id, ...patch })
    return done({ ...row, ...patch })
  }
  const reason = String(res?.error?.details?.reason ?? res?.error?.code ?? "failed").slice(0, 80)
  await s.updateWorkforceActions({ id: row.id, status: "failed", error_reason: reason, result: { status: "error", code: res?.error?.code ?? "internal", audit_id: res?.meta?.audit_id ?? null } })
  throw new FouladError(res?.error?.code ?? "internal", res?.error?.message ?? "The action could not be completed", { ...(res?.error?.details ?? {}), reason, prepared_action: row.id, retryable: true })
}
