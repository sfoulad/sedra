import { SPECIALIST_DEFAULTS } from "../specialist-identity"
import { fact, taskAction, type Advice, type PreparedAction } from "./advice"
import type { L10n } from "./types"

/**
 * Shared helpers for Sara's sales intelligence (docs: foulad/docs/contracts/workforce-sales-intelligence.md).
 * Nothing here contacts a customer: a "draft" is text the merchant reads and sends themselves from their own phone or
 * mail, stored inside a task the merchant owns. No approved customer channel exists, so Sara never sends.
 */

/** Orders newest first, page by page, with a hard cap so one run stays bounded. */
export async function pagedOrders(ctx: any, filter: Record<string, unknown>, o: { pages?: number; page?: number } = {}) {
  const page = o.page ?? 100, out: any[] = []
  for (let p = 0; p < (o.pages ?? 3); p++) {
    const r: any = await ctx.call("orders.list", { ...filter, limit: page, offset: p * page })
    out.push(...(r?.orders ?? []))
    if ((r?.orders ?? []).length < page) break
  }
  return out
}

export const dayMs = 864e5
export const orderLabel = (o: any) => `#${o.display_id}`
export const ymd = (d: Date) => d.toISOString().slice(0, 10)
export const isoWeek = (d: Date) => {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7))
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1))
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t.getTime() - y0.getTime()) / dayMs + 1) / 7)).padStart(2, "0")}`
}
export const monthKey = (d: Date) => d.toISOString().slice(0, 7)

/** What a customer-facing draft is for. The merchant edits and sends it; Core never does. */
export type DraftKind = "quotation_followup" | "payment_reminder" | "win_back" | "repeat_purchase" | "order_issue" | "cancellation_answer"

const DRAFTS: Record<DraftKind, L10n> = {
  quotation_followup: { en: "Hello, we sent you quotation {ref}{valid}. Do you have any questions, or would you like us to go ahead? We are glad to adjust it.", ar: "مرحبًا، أرسلنا لك عرض السعر {ref}{valid}. هل لديك أي استفسار، أو تودّ أن نمضي في التنفيذ؟ يسعدنا تعديله." },
  payment_reminder: { en: "Hello, a friendly reminder that {ref} is due{when}. Please let us know if you need anything from us to complete the payment.", ar: "مرحبًا، تذكير ودّي بأن {ref} مستحق{when}. يرجى إخبارنا إن كنت بحاجة لأي شيء لإتمام الدفع." },
  win_back: { en: "Hello, it has been a while and we would love to see you again. Here is what is new at {biz}{items}. Tell us what you are looking for and we will help.", ar: "مرحبًا، مضى وقت منذ زيارتك الأخيرة ويسعدنا رؤيتك مجددًا. إليك الجديد في {biz}{items}. أخبرنا بما تبحث عنه وسنساعدك." },
  repeat_purchase: { en: "Hello, thank you for your purchase from {biz}. Many customers who bought {a} also liked {b}. Would you like to add it to your next order?", ar: "مرحبًا، شكرًا لشرائك من {biz}. كثير من عملائنا الذين اشتروا {a} أعجبهم أيضًا {b}. هل تودّ إضافته إلى طلبك القادم؟" },
  order_issue: { en: "Hello, we are looking at order {ref}{issue}. We will update you as soon as it is resolved. Thank you for your patience.", ar: "مرحبًا، نراجع الطلب {ref}{issue}. سنوافيك بالتحديث فور حل الأمر. شكرًا لصبرك." },
  cancellation_answer: { en: "Hello, regarding your request to cancel order {ref}: {answer}", ar: "مرحبًا، بخصوص طلبك إلغاء الطلب {ref}: {answer}" },
}

/** A bilingual draft with placeholders filled (values are plain facts, never customer personal data). */
export function draftOf(kind: DraftKind, v: Record<string, string | L10n>): L10n {
  const f = (s: string, lang: "en" | "ar") => s.replace(/\{(\w+)\}/g, (_, k) => { const x = v[k]; return x === undefined ? "" : typeof x === "string" ? x : x[lang] })
  return { en: f(DRAFTS[kind].en, "en"), ar: f(DRAFTS[kind].ar, "ar") }
}

/**
 * A prepared follow-up task that carries a draft message in its detail. Internal task for the merchant's own list:
 * no approval, nothing external. The preview shows the draft so the merchant reads it before creating the task.
 */
export function followupTask(o: { id: string; now: Date; label: L10n; title: string; detail: string; draft?: L10n; priority?: "low" | "normal" | "high" | "urgent"; dueInDays?: number; target?: { screen: string; id?: string } }): PreparedAction {
  const detail = o.draft ? `${o.detail}\n\nDraft message (English):\n${o.draft.en}\n\nمسودة الرسالة (عربي):\n${o.draft.ar}` : o.detail
  const p = taskAction({
    id: o.id, now: o.now, label: o.label, title: o.title, detail, priority: o.priority, dueInDays: o.dueInDays, target: o.target,
    preview: o.draft
      ? { en: `A task is added to your list with this draft to send yourself: "${o.draft.en.slice(0, 200)}"`, ar: `تُضاف مهمة إلى قائمتك مع هذه المسودة لترسلها بنفسك: "${o.draft.ar.slice(0, 200)}"` }
      : { en: "A task is added to your list.", ar: "تُضاف مهمة إلى قائمتك." },
  })
  return p
}

/**
 * A prepared customer message through the business's own helpdesk (support.conversations.create, kind customer_business, about one
 * of the customer's orders). Nothing is sent until the merchant opens the preview, optionally rewrites the text (the action lists
 * subject and text as editable) and runs it themselves as themselves; Sara never writes to a customer on her own. Both languages
 * are in the text so the merchant keeps the one the customer reads. Without an order to attach it to, callers fall back to followupTask.
 */
export function customerMessage(o: { id: string; label: L10n; order_id: string; subject: string; category?: string; draft: L10n; target?: { screen: string; id?: string } }): PreparedAction {
  const text = `${o.draft.en}\n\n${o.draft.ar}`.slice(0, 4000)
  return {
    id: o.id, label: o.label, capability: "support.conversations.create", requires_approval: false, target: o.target,
    preview: { en: `Starts a conversation with the customer about this order, with this message (you can edit it first): "${o.draft.en.slice(0, 300)}"`, ar: `تبدأ محادثة مع العميل حول هذا الطلب بهذه الرسالة (يمكنك تعديلها أولًا): "${o.draft.ar.slice(0, 300)}"` },
    input: { kind: "customer_business", order_id: o.order_id, subject: o.subject.slice(0, 140), category: o.category ?? "other", text },
  }
}

export const specialistName = (k: string) => SPECIALIST_DEFAULTS.find((d) => d.key === k)?.role.en ?? k
export { fact }
export type { Advice, PreparedAction }

/** A date and time in the business time zone, for plain-language text. */
export function localTime(d: string | Date, tz: string): string {
  try { return new Intl.DateTimeFormat("en-GB", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }).format(new Date(d)) } catch { return new Date(d).toISOString().slice(0, 16).replace("T", " ") }
}
