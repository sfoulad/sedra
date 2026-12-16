import { fact, taskAction, type Advice, type PreparedAction } from "./advice"
import { adviceNotice } from "./advice"
import { HOURS } from "./text"
import type { Breach, L10n, Severity } from "./types"

/**
 * Shared helpers for Maryam (customer support). Maryam watches the business's own helpdesk (support.conversations.*) and its
 * customer requests (orders.customer_requests.*) and prepares what a person then runs as themselves: a reply (the person's own
 * support.messages.send, after reading and editing it), a status change, an escalation, a decision or a refund approval. Nothing
 * here writes to a conversation, messages a customer or moves money; a prepared reply is text the person edits and sends.
 * Customer personal data stays out: a notice carries counts, ages, categories, order numbers and ids, never a name, a contact
 * detail, a subject line or any message text (all of that is customer-authored and stays in the conversation).
 * Docs: foulad/docs/contracts/workforce-support-maryam.md.
 */
export const HOUR = 36e5
export const DAY = 864e5
export const ms = (v: unknown) => (v ? Date.parse(String(v)) : NaN)
export const hoursSince = (iso: unknown, now: Date) => (now.getTime() - ms(iso)) / HOUR
export const round1 = (n: number) => Math.round(n * 10) / 10

/** "5 hours" / "3 days", both languages. */
export function ago(hours: number): L10n {
  const h = Math.max(0, Math.round(hours))
  if (h < 48) return HOURS(Math.max(h, 1))
  const d = Math.round(h / 24)
  return { en: `${d} days`, ar: d <= 10 ? `${d} أيام` : `${d} يومًا` }
}
export const orderRef = (displayId: unknown) => `#${displayId}`

/** A conversation as support.conversations.list returns it: only the facts below are ever copied into a notice. */
export const customerOf = (c: any): string | null => (c?.parties ?? []).find((p: any) => p?.type === "customer")?.id ?? null
export const orderOf = (c: any): string | null => c?.links?.order_id ?? null
export const tagsOf = (c: any): string[] => (Array.isArray(c?.tags) ? c.tags.map((t: any) => String(t?.id ?? t)) : [])
export const categoryOf = (c: any): string => String(c?.category?.id ?? "other")
export const categoryLabel = (c: any): L10n => ({ en: String(c?.category?.label?.en ?? categoryOf(c)), ar: String(c?.category?.label?.ar ?? categoryOf(c)) })
export const isOpen = (c: any) => c?.status === "open" || c?.status === "pending"

/** True when the customer wrote last and nobody on the business side has answered since (a draft is not an answer). */
export function awaitingReply(c: any): boolean {
  const cu = ms(c?.last_customer_message_at)
  if (!Number.isFinite(cu)) return false
  const re = ms(c?.last_business_reply_at)
  return !Number.isFinite(re) || re < cu
}

export const PAGE = 100
/**
 * The business's customer conversations, newest activity first, page by page with a hard cap so one run stays bounded.
 * Returns null when the helpdesk cannot be read (the skill is then silent: "not available", never an empty list that would
 * read as "all clear"); `truncated` says more existed than were read.
 */
export async function loadConversations(ctx: any, o: { status?: string; escalated?: boolean; since?: Date; pages?: number } = {}): Promise<{ rows: any[]; truncated: boolean } | null> {
  const rows: any[] = []
  let cursor: string | undefined
  for (let p = 0; p < (o.pages ?? 3); p++) {
    const r: any = await ctx.tryCall("support.conversations.list", { kind: "customer_business", status: o.status ?? "open", ...(o.escalated ? { escalated: true } : {}), ...(o.since ? { updated_since: o.since.toISOString() } : {}), limit: PAGE, ...(cursor ? { cursor } : {}) })
    if (!r?.ok) return p === 0 ? null : { rows, truncated: true }
    rows.push(...(r.data?.conversations ?? []))
    cursor = r.data?.next_cursor ?? undefined
    if (!cursor) return { rows, truncated: false }
  }
  return { rows, truncated: true }
}

/** Order facts for the link between a conversation and its order (no customer or contact data). Null when unreadable. */
export type OrderFacts = { id: string; label: string; status: string | null; fulfillment: string | null; payment: string | null; preparation: string | null; currency: string; paid: number; refunded: number; delivered_at: string | null; items: string[]; /** Line items with their value (the order's own totals), for previews. */ lines?: { title: string; quantity: number; total: number | null }[] }
export async function orderFacts(ctx: any, id: string): Promise<OrderFacts | null> {
  const r: any = await ctx.tryCall("orders.get", { id })
  if (!r?.ok || !r.data) return null
  const o = r.data
  const delivered = (o.fulfillments ?? []).map((f: any) => f?.delivered_at).filter(Boolean).sort().pop() ?? null
  return {
    id: String(o.id ?? id), label: orderRef(o.display_id ?? ""), status: o.status ?? null, fulfillment: o.fulfillment_status ?? null, payment: o.payment_status ?? null, preparation: o.preparation_status ?? null,
    currency: String(o.currency_code ?? "").toUpperCase(), paid: Number(o.paid_total ?? 0), refunded: Number(o.refunded_total ?? 0), delivered_at: delivered,
    items: (o.items_detail ?? o.items ?? []).map((i: any) => String(i?.title ?? "").slice(0, 120)).filter(Boolean),
    lines: (o.items_detail ?? o.items ?? []).filter((i: any) => i?.title).map((i: any) => {
      const q = Number(i.quantity), t = Number(i.total ?? (Number.isFinite(Number(i.unit_price)) && i.unit_price != null ? Number(i.unit_price) * (Number.isFinite(q) ? q : 1) : NaN))
      return { title: String(i.title).slice(0, 120), quantity: Number.isFinite(q) && q > 0 ? q : 1, total: i.total != null || i.unit_price != null ? (Number.isFinite(t) ? t : null) : null }
    }),
  }
}
/** Up to `max` order lookups for a list of conversations, one per distinct order, never more (each is one read). */
export async function ordersFor(ctx: any, convs: any[], max = 10): Promise<Map<string, OrderFacts>> {
  const out = new Map<string, OrderFacts>()
  for (const id of [...new Set(convs.map(orderOf).filter(Boolean) as string[])].slice(0, max)) {
    const f = await orderFacts(ctx, id)
    if (f) out.set(id, f)
  }
  return out
}
export const orderFactRows = (o: OrderFacts | undefined) => (o ? [fact("Order", "الطلب", o.label), ...(o.fulfillment ? [fact("Fulfilment", "التنفيذ", o.fulfillment)] : []), ...(o.payment ? [fact("Payment", "الدفع", o.payment)] : [])] : [])

/** Maryam's advice. */
export const sadvice = (a: Omit<Advice, "specialist">): Advice => ({ ...a, specialist: "support" })
export const convTarget = (id: string) => ({ screen: "support.conversation", id })

/** One finding of a Maryam monitor. Subject keys are prefixed `support.`, so they never collide with another specialist's. */
export function sbreach(key: string, type: string, id: string, severity: Severity, label: string, advice: Advice, extra: Record<string, unknown> = {}, escalations?: Breach["escalations"]): Breach {
  return { subject_key: `support.${key}`.slice(0, 200), subject_type: type, subject_id: id.slice(0, 120), severity, data: { label, advice, ...extra }, ...(escalations ? { escalations } : {}) }
}
/** The usual notice: tell people when episodes open; resolving is silent. */
export const snotice = (one: L10n, many: (n: number) => L10n, severity: Severity = "warning") =>
  (_ctx: any, kind: "opened" | "escalated" | "resolved", eps: any[]) => (kind === "opened" ? adviceNotice({ one, many }, eps, severity) : null)

/* ------------------------------------------------------------------ prepared replies */

export type ReplyKind = "holding" | "apology_delay" | "check_in" | "escalated_update" | "resolution_check"
const REPLIES: Record<ReplyKind, L10n> = {
  holding: { en: "Hello, thank you for contacting {biz}. We have your message and are looking into it. We will get back to you as soon as we have an update.", ar: "مرحبًا، شكرًا لتواصلك مع {biz}. وصلتنا رسالتك ونعمل على متابعتها، وسنعود إليك فور توفر تحديث." },
  apology_delay: { en: "Hello, we are sorry for the delay in replying. Your message matters to us and we are working on it now. We will update you shortly.", ar: "مرحبًا، نعتذر عن التأخر في الرد. رسالتك تهمنا ونعمل عليها الآن، وسنوافيك بالتحديث قريبًا." },
  check_in: { en: "Hello, we wanted to check whether your question is now sorted. If you still need help, just reply here and we will be glad to continue. Otherwise we will mark this conversation as resolved.", ar: "مرحبًا، أردنا التأكد من أن استفسارك قد حُل. إن كنت لا تزال بحاجة إلى مساعدة فرد هنا ويسعدنا المتابعة. وإلا سنعتبر المحادثة منتهية." },
  escalated_update: { en: "Hello, we have asked Sedra support to join this conversation so that you get the help you need as quickly as possible. We will keep you updated here.", ar: "مرحبًا، طلبنا من دعم سيدرا الانضمام إلى هذه المحادثة لتحصل على المساعدة التي تحتاجها بأسرع وقت. سنوافيك بالمستجدات هنا." },
  resolution_check: { en: "Hello, we see that order {ref} has been delivered. We hope everything is as expected. If you need anything else, reply here and we will help; otherwise we will mark this conversation as resolved.", ar: "مرحبًا، نلاحظ أن الطلب {ref} قد وصل. نأمل أن يكون كل شيء كما توقعت. إن احتجت أي شيء فرد هنا وسنساعدك، وإلا سنعتبر المحادثة منتهية." },
}
/** A reply in both languages, with placeholders filled from plain facts (the business name, an order number). */
export function replyText(kind: ReplyKind, v: { biz?: string; ref?: string } = {}): L10n {
  const f = (s: string) => s.replace(/\{biz\}/g, v.biz ?? "").replace(/\{ref\}/g, v.ref ?? "").replace(/\s+/g, " ").replace(/ ([.,،])/g, "$1").trim()
  return { en: f(REPLIES[kind].en), ar: f(REPLIES[kind].ar) }
}

/**
 * A prepared reply: the person's own support.messages.send (public, as themselves), with the text editable. Both languages are in
 * the text so the person keeps the one the customer reads. Nothing is sent until the person opens the preview and runs it; Maryam
 * never writes to a customer on her own. A draft Maryam's triage already wrote is sent with support.drafts.send in the conversation.
 */
export function replyAction(o: { id: string; conversation_id: string; kind: ReplyKind; biz: string; ref?: string; label?: L10n }): PreparedAction {
  const t = replyText(o.kind, { biz: o.biz, ref: o.ref })
  const text = `${t.en}\n\n${t.ar}`.slice(0, 4000)
  return {
    id: o.id, label: o.label ?? { en: "Reply to the customer (edit first)", ar: "الرد على العميل (عدّل أولًا)" }, capability: "support.messages.send", requires_approval: false, target: convTarget(o.conversation_id),
    preview: { en: `Sends this reply to the customer as you, after you read and edit it: "${t.en.slice(0, 300)}"`, ar: `يرسل هذا الرد إلى العميل باسمك بعد أن تقرأه وتعدّله: "${t.ar.slice(0, 300)}"` },
    input: { conversation_id: o.conversation_id, text, visibility: "public" },
  }
}
/** Assigns the conversation to the person who runs it. Nothing is sent to the customer. */
export const takeAction = (conversationId: string): PreparedAction => ({
  id: "take_conversation", label: { en: "Take this conversation", ar: "استلام هذه المحادثة" }, capability: "support.conversations.update", requires_approval: false, target: convTarget(conversationId),
  preview: { en: "Assigns the conversation to you. Nothing is sent to the customer.", ar: "تُسند المحادثة إليك. لا يُرسل شيء إلى العميل." },
  input: { conversation_id: conversationId, assignee: "me" },
})
/** Marks the conversation resolved with a reason the person can edit. The customer is not messaged; a new message reopens it. */
export const resolveAction = (conversationId: string, reason: string): PreparedAction => ({
  id: "resolve_conversation", label: { en: "Mark as resolved", ar: "وضع علامة تم الحل" }, capability: "support.conversations.update", requires_approval: false, target: convTarget(conversationId),
  preview: { en: "Marks the conversation resolved. The customer is not messaged. If the customer writes again it reopens; a resolved conversation closes by itself after 7 days.", ar: "تُوضع على المحادثة علامة تم الحل. لا يُرسل شيء إلى العميل. إن كتب العميل مجددًا تُعاد فتحها؛ وتُغلق المحادثة المحلولة تلقائيًا بعد 7 أيام." },
  input: { conversation_id: conversationId, status: "resolved", reason: reason.slice(0, 300) },
})
/** Brings Sedra support into the conversation (support.manage). The customer sees that Sedra support joined, not the reason. */
export const escalateAction = (conversationId: string, reason: string): PreparedAction => ({
  id: "escalate_conversation", label: { en: "Ask Sedra support to join", ar: "طلب انضمام دعم سيدرا" }, capability: "support.conversations.escalate", requires_approval: false, target: convTarget(conversationId),
  preview: { en: "Brings Sedra support into this conversation. The customer sees that Sedra support joined, not your reason. You can edit the reason first.", ar: "يُضاف دعم سيدرا إلى هذه المحادثة. يرى العميل أن دعم سيدرا انضم ولا يرى السبب. يمكنك تعديل السبب أولًا." },
  input: { conversation_id: conversationId, reason: reason.slice(0, 300) },
})

/** A task for the team's own list (no money, nothing external). */
export function stask(ctx: any, o: { id: string; label: L10n; title: string; detail: string; priority?: "low" | "normal" | "high" | "urgent"; dueInDays?: number; target?: { screen: string; id?: string }; preview?: L10n }): PreparedAction {
  return taskAction({
    id: o.id, now: ctx.now, label: o.label, title: o.title, detail: o.detail, priority: o.priority ?? "normal", dueInDays: o.dueInDays ?? 2, target: o.target ?? { screen: "support.conversations" },
    preview: o.preview ?? { en: `A task is added to your work list, due in ${o.dueInDays ?? 2} days.`, ar: `ستُضاف مهمة إلى قائمة عملك تستحق خلال ${o.dueInDays ?? 2} أيام.` },
  })
}

/* ------------------------------------------------------------------ labels and signals */

export const priorityLabel: Record<string, L10n> = { low: { en: "Low", ar: "منخفضة" }, normal: { en: "Normal", ar: "عادية" }, high: { en: "High", ar: "عالية" }, urgent: { en: "Urgent", ar: "عاجلة" } }
/** Tags that mean the customer is unhappy or something went wrong (Core's fixed vocabulary; no free text). */
export const COMPLAINT_TAGS = ["complaint", "damaged_item", "wrong_item", "late_delivery", "payment_issue", "refund_request", "return_request"] as const
export const TAG_LABELS: Record<string, L10n> = {
  complaint: { en: "Complaints", ar: "الشكاوى" }, damaged_item: { en: "Damaged items", ar: "منتجات تالفة" }, wrong_item: { en: "Wrong items", ar: "منتجات خاطئة" },
  late_delivery: { en: "Late deliveries", ar: "تأخر التوصيل" }, payment_issue: { en: "Payment issues", ar: "مشاكل الدفع" }, refund_request: { en: "Refund requests", ar: "طلبات الاسترداد" }, return_request: { en: "Returns", ar: "الإرجاع" },
}

export const median = (xs: number[]): number | null => {
  const a = xs.filter((x) => Number.isFinite(x)).sort((x, y) => x - y)
  if (!a.length) return null
  const m = Math.floor(a.length / 2)
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}
export { fact }
export type { Advice, PreparedAction }
