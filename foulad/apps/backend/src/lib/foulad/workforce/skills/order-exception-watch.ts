import { defineSkill } from "../engine"
import { adviceNotice, fact, type Advice } from "../advice"
import { draftOf, followupTask, orderLabel, pagedOrders } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): order exceptions. An order that needs action (Medusa status "requires_action": an edit, a claim or an
 * exchange waiting for a decision) and an open customer RETURN request. Cancellation requests belong to
 * sales.cancellation_request. One episode per order; it resolves when the order no longer needs action or the request is
 * closed. Reads only; the resolution steps are a task for the team with a message draft the merchant sends themselves.
 */
export default defineSkill({
  key: "sales.order_exception_watch",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Order exceptions", ar: "استثناءات الطلبات" },
  description: {
    en: "Tells you once when an order needs action (an edit, claim or exchange) or a customer asks to return something, with resolution steps and a message draft.",
    ar: "يبلّغك مرة واحدة عندما يحتاج طلب إلى إجراء (تعديل أو مطالبة أو استبدال) أو يطلب عميل إرجاع شيء، مع خطوات الحل ومسودة رسالة.",
  },
  triggers_text: { en: "When orders change, and every 30 minutes.", ar: "عند تغيّر الطلبات، وكل 30 دقيقة." },
  covers: ["sales.order_exception_watch@1"],
  params: {},
  capabilities: ["orders.list", "orders.customer_requests.list", "memory.assignments.save"],
  events: ["order.canceled", "order.fulfillment_created", "foulad.customer.request"],
  schedule: { every_minutes: 30 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const breaches: Breach[] = []
    const seen = new Set<string>()
    const resolution = (label: string, what: { en: string; ar: string }) => ({
      steps: { en: "Open the order, review what the customer asked, decide, and tell the customer.", ar: "افتح الطلب وراجع ما طلبه العميل وقرر وأبلغ العميل." },
      task: (id: string) => followupTask({
        id: "resolve_exception", now: ctx.now, label: { en: "A task with the resolution steps and a message draft", ar: "مهمة بخطوات الحل ومسودة رسالة" },
        title: `Resolve exception on order ${label}`, detail: `Order ${label}: ${what.en}. Steps: 1) open the order and read the request, 2) decide, 3) tell the customer, 4) close the request.`,
        draft: draftOf("order_issue", { ref: label, issue: { en: `: ${what.en}`, ar: `: ${what.ar}` } }), priority: "high", dueInDays: 1, target: { screen: "orders.detail", id },
      }),
    })
    const act = await pagedOrders(ctx, { status: "requires_action" }, { pages: 1 })
    for (const o of act) {
      const label = orderLabel(o); seen.add(o.id)
      const what = { en: `Order ${label} needs action (an edit, claim or exchange is waiting).`, ar: `الطلب ${label} يحتاج إجراءً (تعديل أو مطالبة أو استبدال بانتظار القرار).` }
      const r = resolution(label, what)
      const advice: Advice = {
        what, why: { en: "A pending change blocks fulfilment and leaves the customer waiting.", ar: "التغيير المعلّق يوقف التنفيذ ويُبقي العميل بالانتظار." },
        recommend: r.steps, specialist: "sales", action: { en: "Open the order and resolve it.", ar: "افتح الطلب وعالجه." }, target: { screen: "orders.detail", id: o.id },
        supporting: [fact("Order", "الطلب", label), fact("Status", "الحالة", "requires_action")], prepared: [r.task(o.id)],
      }
      breaches.push({ subject_key: `order_exception:${o.id}`, subject_type: "order", subject_id: o.id, severity: "warning", data: { label, advice } })
    }
    const reqs: any = await ctx.tryCall("orders.customer_requests.list", { status: "open", kind: "return", limit: 50 })
    for (const q of reqs.ok ? reqs.data?.requests ?? [] : []) {
      const label = `#${q.order_display_id}`
      const what = { en: `A customer asked to return something from order ${label}.`, ar: `طلب عميل إرجاع شيء من الطلب ${label}.` }
      const r = resolution(label, what)
      const advice: Advice = {
        what, why: { en: "An unanswered return request frustrates the customer and can become a dispute.", ar: "طلب الإرجاع دون رد يزعج العميل وقد يتحول إلى نزاع." },
        recommend: r.steps, specialist: "sales", action: { en: "Open the order and answer the request.", ar: "افتح الطلب وأجب عن الطلب." }, target: { screen: "orders.detail", id: q.order_id },
        supporting: [fact("Order", "الطلب", label), fact("Request status", "حالة الطلب", q.status_label?.en ?? q.status)], prepared: [r.task(q.order_id)],
      }
      breaches.push({ subject_key: `order_return:${q.id}`, subject_type: "customer_request", subject_id: q.id, severity: "warning", data: { label, advice, order_id: q.order_id }, escalations: [{ level: 1, at: new Date(new Date(q.requested_at).getTime() + 48 * 36e5), to: "owners" }] })
    }
    return { breaches: breaches.slice(0, 25), decision: { needs_action: act.length, open_returns: reqs.ok ? reqs.data?.count ?? 0 : null } }
  },
  notice(_ctx, kind, eps) {
    if (kind === "escalated") return { severity: "warning", title: { en: "A return request is still waiting", ar: "طلب إرجاع ما زال ينتظر" }, body: { en: "A customer return request has had no answer for two days.", ar: "طلب إرجاع من عميل بلا رد منذ يومين." }, requires_action: true }
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "An order needs your decision", ar: "طلب يحتاج قرارك" }, many: (n) => ({ en: `${n} orders need your decision`, ar: `${n} طلبات تحتاج قرارك` }) }, eps)
  },
})
