import { SPECIALIST_DEFAULTS, type SpecialistKey } from "../specialist-identity"
import { fill, join, listOf } from "./text"
import type { L10n, Notice, RecSpec, Severity } from "./types"

/**
 * One way to tell a merchant what needs attention (Khalid, Business Operations): what happened, why it matters, what
 * Khalid recommends, which specialist can help and what the merchant can do now. Plain business language: no formulas,
 * thresholds' internals or capability names. Stored with each episode (`data.advice`) so the notification, the task and
 * the recommendation all say the same thing, and sent as structured metadata so the apps can present and link it.
 */
export type AdviceTarget = { screen: string; capability?: string; id?: string; /** Several records of the screen (catalog.products): the app filters the list to these ids; where it cannot, it shows the list and the notification still carries each item. */ ids?: string[] }
/**
 * An action Khalid has prepared for the merchant: the exact capability and input, a plain-language preview, and whether
 * it needs an approval. Khalid never runs it: the merchant runs it as themselves through the normal capability path, so
 * permissions, approvals, Face ID and financial controls apply unchanged. Only real, existing capabilities are prepared.
 */
export type PreparedAction = {
  id: string
  label: L10n
  /** What will happen, in business language (no formulas). */
  preview: L10n
  capability: string
  input: Record<string, unknown>
  /** True when the capability needs a person's approval (sensitive or human-approval): the app shows the approval flow. */
  requires_approval: boolean
  target?: AdviceTarget
}
/** A supporting fact shown with advice (real figures only): a plain label and a value already formatted for the merchant. */
/** `source` tells the app where a figure comes from: the accounting ledger (authoritative) or an estimate from commerce data (orders). */
export type Fact = { label: L10n; value: string; source?: "accounting" | "commerce_estimate" | "projection" }
export type Advice = {
  what: L10n
  why: L10n
  recommend: L10n
  /** The specialist who can help with the next step (role key; the app shows the merchant's own name for them). */
  specialist: SpecialistKey | null
  action: L10n
  target?: AdviceTarget
  /** Actions prepared for the merchant (at most 2); see PreparedAction. */
  prepared?: PreparedAction[]
  /** The figures the advice rests on, for the app to show under it (at most 6). */
  supporting?: Fact[]
}

/** A prepared task for the merchant's own work list (memory.assignments.save): not sensitive, no approval, nothing external. */
export function taskAction(o: { id: string; label: L10n; preview: L10n; title: string; detail: string; priority?: "low" | "normal" | "high" | "urgent"; dueInDays?: number; now: Date; objective_id?: string; target?: AdviceTarget }): PreparedAction {
  return {
    id: o.id, label: o.label, preview: o.preview, capability: "memory.assignments.save", requires_approval: false, target: o.target,
    input: { title: o.title.slice(0, 160), detail: o.detail.slice(0, 1500), executor: "person", priority: o.priority ?? "normal", ...(o.dueInDays ? { due_at: new Date(o.now.getTime() + o.dueInDays * 864e5).toISOString() } : {}), ...(o.objective_id ? { objective_id: o.objective_id } : {}) },
  }
}
export const fact = (en: string, ar: string, value: string | number, source?: Fact["source"]): Fact => ({ label: { en, ar }, value: String(value), ...(source ? { source } : {}) })

export const roleOf = (k: SpecialistKey | null): L10n | null => (k ? SPECIALIST_DEFAULTS.find((d) => d.key === k)?.role ?? null : null)

/** The full text for one piece of advice. */
export function adviceBody(a: Advice): L10n {
  const role = roleOf(a.specialist)
  const parts: L10n[] = [
    a.what,
    fill({ en: "Why it matters: {w}", ar: "لماذا يهم: {w}" }, { w: a.why }),
    fill({ en: "Recommended: {r}", ar: "التوصية: {r}" }, { r: a.recommend }),
  ]
  if (role) parts.push(fill({ en: "Your {role} can help.", ar: "يمكن لـ{role} المساعدة." }, { role }))
  parts.push(fill({ en: "You can: {a}", ar: "يمكنك: {a}" }, { a: a.action }))
  if (a.prepared?.length) parts.push(fill({ en: "Prepared for you: {p}", ar: "جهّزنا لك: {p}" }, { p: { en: a.prepared.map((x) => x.label.en).join("; "), ar: a.prepared.map((x) => x.label.ar).join("؛ ") } }))
  return join(parts)
}

export const adviceOf = (e: any): Advice | null => (e?.data?.advice && e.data.advice.what ? (e.data.advice as Advice) : null)

/** A notification for one or more episodes of one skill: the full advice for one, a short list for several. */
export function adviceNotice(title: { one: L10n; many: (n: number) => L10n }, eps: any[], severity: Severity = "warning"): Notice | null {
  const adv = eps.map(adviceOf).filter(Boolean) as Advice[]
  if (!adv.length) return null
  const supporting = adv.slice(0, 5).flatMap((a, i) => (a.supporting ?? []).map((f) => ({ ...f, advice_index: i })))
  const prepared = adv.slice(0, 5).flatMap((a, i) => (a.prepared ?? []).map((p) => ({ ...p, advice_index: i })))
  const meta = { advice: adv.slice(0, 5), ...(prepared.length ? { prepared_actions: prepared } : {}), ...(supporting.length ? { supporting } : {}), related_specialist: adv[0].specialist, target: adv[0].target ?? null, ...(adv.length > 1 ? { more: adv.length - 5 > 0 ? adv.length - 5 : 0 } : {}) }
  if (adv.length === 1) return { title: title.one, body: adviceBody(adv[0]), severity, requires_action: severity !== "info", data: meta }
  const list = listOf(adv.map((a) => a.what.en), 3)
  const listAr = listOf(adv.map((a) => a.what.ar), 3)
  return {
    title: title.many(adv.length), severity, requires_action: severity !== "info", data: meta,
    body: join([{ en: list.en, ar: listAr.ar }, { en: `Recommended: ${adv[0].recommend.en}`, ar: `التوصية: ${adv[0].recommend.ar}` }, { en: "Open Business Operations to see each one.", ar: "افتح إدارة الأعمال لعرض كل واحد." }]),
  }
}

/** The same advice as a recommendation people can accept or decline. */
export function adviceRecommendation(category: RecSpec["category"], a: Advice, evidence: { source: string; summary: string }[]): RecSpec {
  const p = a.prepared?.[0]
  return { category, title: a.what, body: adviceBody(a), evidence, ...(p ? { proposed_action: { capability: p.capability, input: p.input, note: p.preview.en.slice(0, 300) } } : {}) }
}

/** Two decimals for a percentage change, never a fabricated figure: null stays null. */
export const pct = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10) / 10 : null)
