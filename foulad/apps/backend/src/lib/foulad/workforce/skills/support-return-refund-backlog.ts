import { defineSkill } from "../engine"
import { fact } from "../advice"
import { fill } from "../text"
import { DAY, ago, convTarget, hoursSince, loadConversations, ms, orderFacts, orderFactRows, orderOf, sadvice, sbreach, snotice, stask, tagsOf, takeAction, type OrderFacts } from "../support-kit"
import { currencyDecimals } from "../../money-precision"
import type { Breach, L10n } from "../types"
import type { PreparedAction } from "../advice"

/**
 * Maryam (support): the return and refund backlog. Two sources, one episode per item:
 *  - an open customer RETURN request older than `aged_after_days` (Sara announces new requests and reminds the owners at 48 hours;
 *    Maryam takes over the aged ones and prepares the decision): requested or in review -> accept or decline; accepted -> the refund
 *    approval for what was paid and not yet refunded, and closing the request. Cancellation requests stay with Sara.
 *  - a conversation about a refund or return where no request is on file for the order: a task to check eligibility.
 * Decisions and refunds are prepared, never run: orders.customer_requests.decide is a manager's decision, orders.refund is an approval.
 * Nothing is sent to the customer; the request's own text is customer-authored and is not copied.
 */
const REASON: Record<string, string> = { accept: "Return accepted after review.", decline: "Return declined after review.", resolve: "Return handled and closed." }

function decide(requestId: string, orderId: string, decision: "accept" | "decline" | "resolve", label: string): PreparedAction {
  const t: Record<string, { label: L10n; preview: L10n }> = {
    accept: { label: { en: "Accept the return", ar: "قبول الإرجاع" }, preview: { en: `Marks the return of order ${label} as accepted. It moves no money and sends nothing to the customer. You can edit the reason first.`, ar: `يضع علامة قبول على إرجاع الطلب ${label}. لا ينقل أموالًا ولا يرسل شيئًا للعميل. يمكنك تعديل السبب أولًا.` } },
    decline: { label: { en: "Decline the return", ar: "رفض الإرجاع" }, preview: { en: `Declines the return of order ${label} and closes the request. It sends nothing to the customer, so tell them yourself. You can edit the reason first.`, ar: `يرفض إرجاع الطلب ${label} ويغلق الطلب. لا يرسل شيئًا للعميل فأبلغه بنفسك. يمكنك تعديل السبب أولًا.` } },
    resolve: { label: { en: "Close the request as handled", ar: "إغلاق الطلب بعد المعالجة" }, preview: { en: `Closes the accepted return request on order ${label} once it is handled. It moves no money. You can edit the reason first.`, ar: `يغلق طلب الإرجاع المقبول على الطلب ${label} بعد معالجته. لا ينقل أموالًا. يمكنك تعديل السبب أولًا.` } },
  }
  return { id: `${decision}_return`, label: t[decision].label, preview: t[decision].preview, capability: "orders.customer_requests.decide", requires_approval: false, target: { screen: "orders.detail", id: orderId }, input: { order_id: orderId, request_id: requestId, decision, reason: REASON[decision] } }
}
export function refundAction(o: OrderFacts): PreparedAction | null {
  const due = Math.round((o.paid - o.refunded) * 10 ** currencyDecimals(o.currency)) / 10 ** currencyDecimals(o.currency)
  if (!(due > 0)) return null
  const amount = due.toFixed(currencyDecimals(o.currency))
  const lines = (o.lines ?? []).slice(0, 8).map((l) => `${l.title} x${l.quantity}${l.total != null ? ` (${l.total.toFixed(currencyDecimals(o.currency))} ${o.currency})` : ""}`)
  const more = (o.lines ?? []).length > 8 ? ` +${(o.lines ?? []).length - 8}` : ""
  const listEn = lines.length ? ` Items on the order: ${lines.join("; ")}${more}. The amount is the full paid-minus-refunded total and cannot be edited here.` : ""
  const listAr = lines.length ? ` المنتجات في الطلب: ${lines.join("؛ ")}${more}. المبلغ هو إجمالي المدفوع بعد خصم المسترد ولا يمكن تعديله هنا.` : ""
  return {
    id: "refund_return", label: { en: "Prepare the refund for approval", ar: "تجهيز الاسترداد للموافقة" }, capability: "orders.refund", requires_approval: true, target: { screen: "orders.detail", id: o.id },
    preview: { en: `Asks for approval to refund ${amount} ${o.currency} (what was paid and not yet refunded) on order ${o.label}. Nothing is refunded until a manager approves. If only part of the order is returned, decline this and refund the right amount from the order. You can edit the note first.${listEn}`, ar: `يطلب الموافقة على استرداد ${amount} ${o.currency} (المدفوع وغير المسترد) للطلب ${o.label}. لا يُسترد شيء قبل موافقة المدير. إن أُرجع جزء من الطلب فقط فارفض هذا واسترد المبلغ الصحيح من الطلب. يمكنك تعديل الملاحظة أولًا.${listAr}` },
    input: { order_id: o.id, amount, note: "Refund for an accepted return." },
  }
}

export default defineSkill({
  key: "support.return_refund_backlog",
  version: "1.0.0",
  specialist: "support",
  kind: "monitor",
  title: { en: "Returns and refunds waiting", ar: "إرجاع واسترداد بالانتظار" },
  description: {
    en: "Tracks return requests and refund conversations that wait too long, and prepares the decision and the refund approval. It moves no money by itself.",
    ar: "يتابع طلبات الإرجاع ومحادثات الاسترداد التي طال انتظارها، ويجهّز القرار وموافقة الاسترداد. لا ينقل أموالًا بنفسه.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["support.return_refund_backlog@1"],
  params: { aged_after_days: { type: "integer", min: 1, max: 30, default: 3, label: { en: "Waiting for (days)", ar: "بالانتظار منذ (أيام)" }, help: { en: "A return request open longer than this is flagged.", ar: "يُنبَّه طلب الإرجاع المفتوح أكثر من هذه المدة." } } },
  capabilities: ["orders.customer_requests.list", "orders.get", "support.conversations.list"],
  events: [],
  schedule: { every_minutes: 360 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const aged = Number(ctx.params.aged_after_days)
    const rq: any = await ctx.tryCall("orders.customer_requests.list", { status: "open", kind: "return", limit: 50 })
    if (!rq?.ok) return { breaches: [], decision: { available: false } }
    const requests: any[] = rq.data?.requests ?? []
    const onFile = new Set(requests.map((q) => q.order_id))
    const breaches: Breach[] = []
    let reads = 0
    for (const q of requests) {
      const days = (ctx.now.getTime() - ms(q.requested_at)) / DAY
      if (days < aged) continue
      const label = `#${q.order_display_id}`
      const o = reads++ < 10 ? await orderFacts(ctx, q.order_id) : null
      const accepted = q.status === "accepted"
      const refund = accepted && o ? refundAction(o) : null
      const prepared: PreparedAction[] = accepted ? [...(refund ? [refund] : []), decide(q.id, q.order_id, "resolve", label)] : [decide(q.id, q.order_id, "accept", label), decide(q.id, q.order_id, "decline", label)]
      const advice = sadvice({
        what: fill({ en: "A return request on order {n} has waited {t} ({s}).", ar: "طلب إرجاع على الطلب {n} ينتظر منذ {t} ({s})." }, { n: label, t: ago(days * 24), s: { en: String(q.status_label?.en ?? q.status), ar: String(q.status_label?.ar ?? q.status) } }),
        why: { en: "A return nobody answers is the most common reason a customer disputes the payment or leaves a bad review.", ar: "إرجاع بلا رد هو أكثر أسباب النزاع على الدفع أو التقييم السيئ شيوعًا." },
        recommend: accepted ? { en: "Refund what is due once the item is back, then close the request.", ar: "استرد المبلغ المستحق عند وصول المنتج ثم أغلق الطلب." } : { en: "Decide now: accept or decline, and tell the customer.", ar: "قرر الآن: اقبل أو ارفض، وأبلغ العميل." },
        action: { en: "Open the order.", ar: "افتح الطلب." }, target: { screen: "orders.detail", id: q.order_id },
        supporting: [fact("Order", "الطلب", label), fact("Waiting", "مدة الانتظار", ago(days * 24).en), ...(o ? orderFactRows(o).slice(1) : [])],
        prepared: prepared.slice(0, 2),
      })
      breaches.push(sbreach(`return_backlog:${q.id}`, "customer_request", q.id, days >= aged * 2 ? "critical" : "warning", label, advice, { order_id: q.order_id, request_id: q.id, status: q.status }, [{ level: 1, at: new Date(ms(q.requested_at) + aged * 2 * DAY), to: "owners" }]))
    }
    // Refund or return talked about in a conversation, with no request on file for the order.
    const L = await loadConversations(ctx, { status: "open" })
    for (const c of L?.rows ?? []) {
      const oid = orderOf(c)
      if (!oid || onFile.has(oid) || c.links?.customer_request_id || c.escalated) continue
      if (!(tagsOf(c).some((t) => t === "refund_request" || t === "return_request") || c.category?.id === "return")) continue
      if (hoursSince(c.created_at, ctx.now) < 24) continue
      const o = reads++ < 10 ? await orderFacts(ctx, oid) : null
      const advice = sadvice({
        what: fill({ en: "A customer asked for a refund or return in a conversation about {n}, but no request is on file.", ar: "عميل طلب استردادًا أو إرجاعًا في محادثة حول {n}، لكن لا يوجد طلب مسجل." }, { n: o ? { en: `order ${o.label}`, ar: `الطلب ${o.label}` } : { en: "an order", ar: "طلب" } }),
        why: { en: "Without a request the decision, the refund and the follow-up have no owner and the customer keeps waiting.", ar: "بدون طلب مسجل لا يملك القرار والاسترداد والمتابعة صاحبًا ويبقى العميل بانتظار." },
        recommend: { en: "Check the order and the return conditions, decide, and answer in the conversation. Refund only from the order, with approval.", ar: "افحص الطلب وشروط الإرجاع وقرر وأجب في المحادثة. ولا تسترد إلا من الطلب وبموافقة." },
        action: { en: "Open the conversation.", ar: "افتح المحادثة." }, target: convTarget(c.id),
        supporting: o ? orderFactRows(o) : [fact("Request on file", "طلب مسجل", "no")],
        prepared: [stask(ctx, { id: "check_refund_eligibility", label: { en: "Add a task to decide this refund or return", ar: "أضف مهمة للبت في هذا الاسترداد أو الإرجاع" }, title: `Decide a refund or return${o ? ` on ${o.label}` : ""}`, detail: "A customer asked for a refund or return in a conversation and no request is on file. Check the order and return conditions, then answer the customer.", priority: "high", dueInDays: 1, target: convTarget(c.id) }), ...(c.assignee ? [] : [takeAction(c.id)])].slice(0, 2),
      })
      breaches.push(sbreach(`refund_conversation:${c.id}`, "conversation", c.id, "warning", "Refund conversation", advice, { conversation_id: c.id, order_id: oid }))
    }
    return { breaches: breaches.slice(0, 25), decision: { open_return_requests: requests.length, flagged: breaches.length } }
  },
  notice(ctx, kind, eps) {
    if (kind === "escalated") return { severity: "critical", title: { en: "A return request is badly overdue", ar: "طلب إرجاع متأخر جدًا" }, body: { en: "A customer's return request has waited far too long for a decision. Open the order and decide.", ar: "طلب إرجاع من عميل ينتظر قرارًا منذ وقت طويل جدًا. افتح الطلب وقرر." }, requires_action: true, data: { related_specialist: "support", target: { screen: "orders.list" } } }
    return snotice({ en: "A return or refund is waiting", ar: "إرجاع أو استرداد بالانتظار" }, (n) => ({ en: `${n} returns or refunds are waiting`, ar: `${n} حالات إرجاع أو استرداد بالانتظار` }))(ctx, kind, eps)
  },
})
