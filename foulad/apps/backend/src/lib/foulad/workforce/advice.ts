import { SPECIALIST_DEFAULTS, type SpecialistKey } from "../specialist-identity"
import { fill, join, listOf } from "./text"
import type { L10n, Notice, RecSpec, Severity } from "./types"

/**
 * One way to tell a merchant what needs attention (Khalid, Business Operations): what happened, why it matters, what
 * Khalid recommends, which specialist can help and what the merchant can do now. Plain business language: no formulas,
 * thresholds' internals or capability names. Stored with each episode (`data.advice`) so the notification, the task and
 * the recommendation all say the same thing, and sent as structured metadata so the apps can present and link it.
 */
export type AdviceTarget = { screen: string; capability?: string; id?: string }
export type Advice = {
  what: L10n
  why: L10n
  recommend: L10n
  /** The specialist who can help with the next step (role key; the app shows the merchant's own name for them). */
  specialist: SpecialistKey | null
  action: L10n
  target?: AdviceTarget
}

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
  return join(parts)
}

export const adviceOf = (e: any): Advice | null => (e?.data?.advice && e.data.advice.what ? (e.data.advice as Advice) : null)

/** A notification for one or more episodes of one skill: the full advice for one, a short list for several. */
export function adviceNotice(title: { one: L10n; many: (n: number) => L10n }, eps: any[], severity: Severity = "warning"): Notice | null {
  const adv = eps.map(adviceOf).filter(Boolean) as Advice[]
  if (!adv.length) return null
  const meta = { advice: adv.slice(0, 5), related_specialist: adv[0].specialist, target: adv[0].target ?? null, ...(adv.length > 1 ? { more: adv.length - 5 > 0 ? adv.length - 5 : 0 } : {}) }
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
  return { category, title: a.what, body: adviceBody(a), evidence }
}

/** Two decimals for a percentage change, never a fabricated figure: null stays null. */
export const pct = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10) / 10 : null)
