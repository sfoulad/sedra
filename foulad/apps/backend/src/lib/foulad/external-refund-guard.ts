import { FouladError } from "./errors"

/**
 * Independent confirmation of externally recorded provider refunds (owner directive 2026-12-22).
 *
 * The person who recorded a provider refund, or who proposed it (an AI proposal runs as the approving person, so
 * recorded_by is the approver and the proposer is kept as provenance), can never confirm it. A different, signed-in
 * person with payments.refund_external_confirm must. Pure helpers only (no storage access) so the guard is unit tested.
 */

export type RefundProvenance = { type: string; id: string; approval_id: string }

const MARKER_RE = /\s?\[sedra:requested_by=([A-Za-z_.]{1,40}):([^\]\s]{1,80}) approval=([^\]\s]{1,80})\]/g

/** User-authored text can never carry (forge) a provenance marker. */
export const neutralizeMarker = (text: string) => text.replace(/\[sedra:/gi, "(sedra:")

/** Appends the server-written provenance marker (the proposer of an approved execution) to the record note. */
export function withProvenance(note: string, p: RefundProvenance | null): string {
  return p ? `${neutralizeMarker(note)} [sedra:requested_by=${p.type}:${p.id} approval=${p.approval_id}]` : neutralizeMarker(note)
}

/** The last marker in a stored note (the server appends its own after any text), or null. */
export function provenanceOf(note: string | null | undefined): RefundProvenance | null {
  const all = [...String(note ?? "").matchAll(MARKER_RE)]
  const m = all[all.length - 1]
  return m ? { type: m[1], id: m[2], approval_id: m[3] } : null
}

export const stripProvenance = (note: string | null | undefined) => (note == null ? note ?? null : String(note).replace(MARKER_RE, ""))

export type ConfirmRefusalReason = "human_confirmer_required" | "cannot_confirm_own_record" | "no_independent_confirmer"

/** Why this actor may not confirm this record, or null. Does not look at who else could (see refusalFor). */
export function selfConfirmReason(actor: { type?: string; id?: string }, row: { recorded_by?: string | null; note?: string | null }): Exclude<ConfirmRefusalReason, "no_independent_confirmer"> | null {
  if (actor.type !== "user" || !actor.id) return "human_confirmer_required"
  const requester = provenanceOf(row.note)
  if (actor.id === row.recorded_by || (requester && actor.id === requester.id)) return "cannot_confirm_own_record"
  return null
}

const MESSAGES: Record<ConfirmRefusalReason, { message: string; user: { en: string; ar: string }; status: "forbidden" | "conflict" }> = {
  human_confirmer_required: {
    status: "forbidden",
    message: "A provider refund can only be confirmed by a signed-in person, never by an AI assistant or an API credential",
    user: { en: "Only a signed-in person can confirm a provider refund.", ar: "لا يمكن تأكيد استرداد المزود إلا من شخص مسجّل الدخول." },
  },
  cannot_confirm_own_record: {
    status: "forbidden",
    message: "The person who recorded or proposed this refund cannot confirm it. Another owner must check it against the provider portal or statement and confirm it. Nothing was changed.",
    user: {
      en: "You recorded or proposed this refund, so you cannot confirm it. Ask another owner to check it against the provider portal or statement and confirm it.",
      ar: "أنت من سجّل هذا الاسترداد أو اقترحه، لذلك لا يمكنك تأكيده. اطلب من مالك آخر مراجعته مع بوابة المزود أو كشف الحساب وتأكيده.",
    },
  },
  no_independent_confirmer: {
    status: "conflict",
    message: "This refund must be confirmed by a different person than the one who recorded it, and this business has no other person who can confirm provider refunds. Add another owner (or give a second person the permission to confirm provider refunds), then confirm it. Nothing was changed.",
    user: {
      en: "This refund needs a second person to confirm it, and your business has no one else who can. Add another owner (or give a second person the permission to confirm provider refunds), then ask them to confirm it.",
      ar: "يحتاج هذا الاسترداد إلى شخص ثانٍ لتأكيده، ولا يوجد في نشاطك التجاري من يستطيع ذلك. أضف مالكًا آخر (أو امنح شخصًا ثانيًا صلاحية تأكيد استردادات المزود) ثم اطلب منه تأكيده.",
    },
  },
}

export function refusalError(reason: ConfirmRefusalReason, details: Record<string, unknown> = {}) {
  const m = MESSAGES[reason]
  return new FouladError(m.status, m.message, { reason, ...details }, m.user)
}

/**
 * The refusal for this actor and record: self confirmation is refused; when nobody else in the business holds the
 * permission the reason is the clearer no_independent_confirmer (there is no bypass for a one-person business).
 */
export async function refusalFor(actor: { type?: string; id?: string }, row: { recorded_by?: string | null; note?: string | null }, otherConfirmerExists: () => Promise<boolean>): Promise<ConfirmRefusalReason | null> {
  const r = selfConfirmReason(actor, row)
  if (!r) return null
  if (r === "cannot_confirm_own_record" && !(await otherConfirmerExists())) return "no_independent_confirmer"
  return r
}
