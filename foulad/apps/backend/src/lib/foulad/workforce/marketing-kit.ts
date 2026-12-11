import { adviceBody, taskAction, type Advice, type AdviceTarget, type PreparedAction } from "./advice"
import { join, listOf } from "./text"
import type { Breach, L10n, Notice, Severity } from "./types"

/**
 * Shared helpers for Noor (marketing): product content, seasonal campaign previews, storefront health and promotions.
 * Noor prepares drafts and previews; she never publishes, schedules, activates or messages anyone. Every action she prepares is
 * a capability the person runs as themselves (publishing and scheduling keep their approval). Docs:
 * foulad/docs/contracts/workforce-marketing-noor.md.
 */
export const mkadvice = (a: Omit<Advice, "specialist">): Advice => ({ ...a, specialist: "marketing" })

/** One finding of a Noor monitor. The subject key is prefixed `marketing.` so it never collides with another specialist's. */
export function mkbreach(key: string, type: string, id: string, severity: Severity, label: string, advice: Advice, extra: Record<string, unknown> = {}): Breach {
  return { subject_key: `marketing.${key}`.slice(0, 200), subject_type: type, subject_id: id.slice(0, 120), severity, data: { label, advice, ...extra } }
}

/** A task for the team's own list (no external effect). */
export function mktask(ctx: any, o: { id: string; label: L10n; title: string; detail: string; priority?: "low" | "normal" | "high" | "urgent"; dueInDays?: number; target?: AdviceTarget }): PreparedAction {
  return taskAction({
    id: o.id, now: ctx.now, label: o.label, title: o.title, detail: o.detail, priority: o.priority ?? "normal", dueInDays: o.dueInDays ?? 3, target: o.target,
    preview: { en: "A task is added to your work list.", ar: "ستُضاف مهمة إلى قائمة عملك." } as any,
  })
}

/** At most this many findings are shown (and bound to prepared actions) in one notification; the engine passes exactly the claimed episodes. */
export const MAX_ADVICE = 10

/**
 * A notification for the opened episodes of one skill. Unlike adviceNotice it keeps every episode's advice (up to MAX_ADVICE), so each
 * item keeps its own target and prepared actions and the actions stay bound to their episodes. `extra` is merged into the data
 * (affected list, batch preview, target).
 */
export function mkNotice(title: { one: L10n; many: (n: number) => L10n }, eps: any[], severity: Severity, extra: Record<string, unknown> = {}): Notice | null {
  const adv = eps.map((e) => e?.data?.advice).filter((a) => a && a.what) as Advice[]
  if (!adv.length) return null
  const shown = adv.slice(0, MAX_ADVICE)
  const prepared = shown.flatMap((a, i) => (a.prepared ?? []).map((p) => ({ ...p, advice_index: i })))
  const supporting = shown.slice(0, 5).flatMap((a, i) => (a.supporting ?? []).map((f) => ({ ...f, advice_index: i })))
  const data = { advice: shown, ...(prepared.length ? { prepared_actions: prepared } : {}), ...(supporting.length ? { supporting } : {}), related_specialist: "marketing", target: shown[0].target ?? null, ...(adv.length > shown.length ? { more: adv.length - shown.length } : {}), ...extra }
  if (adv.length === 1) return { title: title.one, body: adviceBody(adv[0]), severity, requires_action: severity !== "info", data }
  const list = listOf(adv.map((a) => a.what.en), 3), listAr = listOf(adv.map((a) => a.what.ar), 3)
  return {
    title: title.many(adv.length), severity, requires_action: severity !== "info", data,
    body: join([{ en: list.en, ar: listAr.ar }, { en: `Recommended: ${adv[0].recommend.en}`, ar: `التوصية: ${adv[0].recommend.ar}` }, { en: "Open the notification to review each one.", ar: "افتح الإشعار لمراجعة كل واحد." }]),
  }
}

/** The usual opened-only notice. */
export const mknotice = (one: L10n, many: (n: number) => L10n, severity: Severity = "info") =>
  (_ctx: any, kind: "opened" | "escalated" | "resolved", eps: any[]) => (kind === "opened" ? mkNotice({ one, many }, eps, severity) : null)

/* ------------------------------------------------------------------ deterministic product text */

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}.`)

/**
 * A starting description built only from what the business already recorded: the product's own title, its category names and its
 * option values, plus the store name. No claims, materials, sizes, prices or benefits are invented, and no model is called. The person
 * edits it before it is saved; catalog.products.validate_text checks it first. Returns null when there is nothing verifiable to say.
 * The Arabic description is built only from Arabic text the product already has (its Arabic name, plus category and option names that
 * are themselves in Arabic): English text is never put into an Arabic field. Without an Arabic name `description_ar` is null (no
 * Arabic description is prepared; Sedra does not translate).
 */
const HAS_ARABIC = /[\u0600-\u06FF]/
export function suggestDescriptions(p: { title?: string; title_ar?: string | null; categories?: { name?: string }[]; options?: { title?: string; values?: string[] }[] }, store: string) {
  const title = String(p.title ?? "").trim()
  if (!title) return null
  const cats = (p.categories ?? []).map((c) => String(c.name ?? "").trim()).filter(Boolean).slice(0, 3)
  const opts = (p.options ?? []).filter((o) => o.title && (o.values ?? []).length).slice(0, 2).map((o) => ({ t: String(o.title).trim(), v: (o.values ?? []).slice(0, 6).map((x) => String(x).trim()).filter(Boolean) })).filter((o) => o.v.length)
  const shop = String(store ?? "").trim()
  const en = [`${title}.`, cats.length ? `Category: ${cats.join(", ")}.` : "", ...opts.map((o) => `${o.t}: ${o.v.join(", ")}.`), shop ? `Order online from ${shop}.` : "Order online."].filter(Boolean).join(" ")
  const nameAr = String(p.title_ar ?? "").trim()
  if (!HAS_ARABIC.test(nameAr)) return { description: clip(en, 600), description_ar: null as string | null }
  const catsAr = cats.filter((c) => HAS_ARABIC.test(c))
  const optsAr = opts.filter((o) => HAS_ARABIC.test(o.t) && o.v.every((x) => HAS_ARABIC.test(x)))
  const ar = [`${nameAr}.`, catsAr.length ? `الفئة: ${catsAr.join("، ")}.` : "", ...optsAr.map((o) => `${o.t}: ${o.v.join("، ")}.`), shop && HAS_ARABIC.test(shop) ? `اطلب عبر الإنترنت من ${shop}.` : "اطلب عبر الإنترنت."].filter(Boolean).join(" ")
  return { description: clip(en, 600), description_ar: clip(ar, 600) as string | null }
}

/** Marketing-relevant text of a product as the search returns it. */
export const productLabel = (p: any) => String(p?.title ?? p?.handle ?? p?.id ?? "").slice(0, 120)
