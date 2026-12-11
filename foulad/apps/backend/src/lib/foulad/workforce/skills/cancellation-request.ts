import { defineSkill } from "../engine"
import { adviceNotice, fact, type Advice, type PreparedAction } from "../advice"
import { draftOf, orderLabel } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): a customer asked to cancel an order. The decision belongs to an authorised manager: Sara prepares the
 * accept and decline actions (orders.customer_requests.decide, a manager-level capability, with a suggested reason in
 * both languages and what accepting would do), and the manager runs one. Sara never decides, never refunds (accepting is
 * refused by the order cancel while a captured payment is unrefunded) and never contacts the customer: a draft of the
 * answer is part of the prepared preview. A reminder goes to the owners after 24 hours.
 */
export default defineSkill({
  key: "sales.cancellation_request",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Cancellation requests", ar: "طلبات الإلغاء" },
  description: {
    en: "Tells the managers once when a customer asks to cancel an order, with the order's facts and two prepared answers (accept or decline) with suggested reasons. The decision stays with a manager; a reminder goes to the owners after a day.",
    ar: "يبلّغ المديرين مرة واحدة عندما يطلب عميل إلغاء طلب، مع معلومات الطلب وجوابين جاهزين (قبول أو رفض) بأسباب مقترحة. يبقى القرار للمدير، وتصل تذكرة للمالكين بعد يوم.",
  },
  triggers_text: { en: "When a customer requests a cancellation, and every 30 minutes.", ar: "عند طلب عميل الإلغاء، وكل 30 دقيقة." },
  covers: ["sales.cancellation_request@1"],
  params: { remind_after_hours: { type: "hours", min: 1, max: 168, default: 24, label: { en: "Remind the owners after", ar: "تذكير المالكين بعد" }, help: { en: "Owners are told once if a request is still open.", ar: "يُبلَّغ المالكون مرة إن بقي الطلب مفتوحًا." } } },
  capabilities: ["orders.customer_requests.list", "orders.list"],
  events: ["foulad.customer.request"],
  schedule: { every_minutes: 30 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const r: any = await ctx.tryCall("orders.customer_requests.list", { status: "open", kind: "cancel", limit: 50 })
    if (!r.ok) return { breaches: [], decision: { available: false } }
    const breaches: Breach[] = []
    for (const q of r.data?.requests ?? []) {
      const ol: any = await ctx.tryCall("orders.list", { q: String(q.order_id), limit: 1 })
      const o = ol.ok ? (ol.data?.orders ?? []).find((x: any) => x.id === q.order_id) : null
      const label = `#${q.order_display_id}`
      const paid = o?.payment_summary?.paid, state = o?.payment_summary?.payment_state
      const prepared = (decision: "accept" | "decline"): PreparedAction => {
        const reason = decision === "accept"
          ? { en: "Cancellation accepted at the customer's request.", ar: "قُبل الإلغاء بناءً على طلب العميل." }
          : { en: "The order is already being prepared and can no longer be cancelled.", ar: "الطلب قيد التجهيز ولم يعد قابلًا للإلغاء." }
        const answer = decision === "accept" ? { en: "we have cancelled it.", ar: "تم إلغاؤه." } : { en: "unfortunately it can no longer be cancelled.", ar: "للأسف لم يعد بالإمكان إلغاؤه." }
        const refundNote = decision === "accept" && paid && Number(paid) > 0 ? { en: " The order was paid: accepting is refused until the payment is refunded, which stays a separate approved action.", ar: " الطلب مدفوع: يُرفض القبول حتى يُسترد المبلغ، وهذا إجراء منفصل بموافقة." } : { en: "", ar: "" }
        const draft = draftOf("cancellation_answer", { ref: label, answer })
        return {
          id: decision === "accept" ? "accept_cancellation" : "decline_cancellation",
          label: decision === "accept" ? { en: "Accept the cancellation", ar: "قبول الإلغاء" } : { en: "Decline the cancellation", ar: "رفض الإلغاء" },
          preview: { en: `${decision === "accept" ? `Order ${label} will be cancelled.` : `Order ${label} stays open.`}${refundNote.en} Suggested reason: "${reason.en}" Draft answer to send yourself: "${draft.en}"`, ar: `${decision === "accept" ? `سيُلغى الطلب ${label}.` : `يبقى الطلب ${label} مفتوحًا.`}${refundNote.ar} السبب المقترح: "${reason.ar}" مسودة الجواب لترسلها بنفسك: "${draft.ar}"` },
          capability: "orders.customer_requests.decide", input: { order_id: q.order_id, request_id: q.id, decision, reason: reason.en }, requires_approval: false, target: { screen: "orders.detail", id: q.order_id },
        }
      }
      const advice: Advice = {
        what: fill({ en: "A customer asked to cancel order {n}.", ar: "طلب عميل إلغاء الطلب {n}." }, { n: label }),
        why: { en: "A quick, clear answer keeps the customer's trust and avoids preparing an order that will be cancelled.", ar: "الجواب السريع والواضح يحفظ ثقة العميل ويجنّبك تجهيز طلب سيُلغى." },
        recommend: { en: "Decide today: accept if it has not been prepared, decline if it is already on its way.", ar: "قرر اليوم: اقبل إن لم يُجهَّز، وارفض إن كان في طريقه." },
        specialist: "sales", action: { en: "Open the order and decide the request.", ar: "افتح الطلب وقرر الطلب." }, target: { screen: "orders.detail", id: q.order_id },
        supporting: [fact("Order", "الطلب", label), fact("Preparation", "التجهيز", o?.preparation_status ?? "unknown"), ...(state ? [fact("Payment", "الدفع", state)] : []), ...(o ? [fact("Order total", "إجمالي الطلب", `${o.total} ${String(o.currency_code ?? "").toUpperCase()}`)] : [])],
        prepared: [prepared("accept"), prepared("decline")],
      }
      breaches.push({ subject_key: `cancel_request:${q.id}`, subject_type: "customer_request", subject_id: q.id, severity: "warning", data: { label, advice, order_id: q.order_id }, escalations: [{ level: 1, at: new Date(new Date(q.requested_at).getTime() + Number(ctx.params.remind_after_hours) * 36e5), to: "owners" }] })
    }
    return { breaches, decision: { open_cancellations: breaches.length } }
  },
  notice(_ctx, kind, eps) {
    if (kind === "escalated") return { severity: "warning", title: { en: "A cancellation request is still open", ar: "طلب إلغاء ما زال مفتوحًا" }, body: { en: "A customer's cancellation request has had no decision. Open the order to decide.", ar: "طلب إلغاء من عميل بلا قرار. افتح الطلب لتقرر." }, requires_action: true }
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A customer asked to cancel an order", ar: "عميل طلب إلغاء طلب" }, many: (n) => ({ en: `${n} cancellation requests need a decision`, ar: `${n} طلبات إلغاء تحتاج قرارًا` }) }, eps)
  },
})
