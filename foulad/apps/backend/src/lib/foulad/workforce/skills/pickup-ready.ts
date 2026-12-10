import { defineSkill } from "../engine"
import { adviceNotice, fact, type Advice } from "../advice"
import { dayMs, draftOf, followupTask, orderLabel, pagedOrders } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): the staff side of "ready for pickup". Two internal checks, nothing is sent to the customer (no approved
 * customer channel exists):
 *  - an order still "being prepared" after a few hours: the team is told once and the merchant gets a prepared
 *    "mark ready" action (orders.ready) to run when it really is ready;
 *  - an order marked ready that has not been collected or dispatched after a few days: a task for the team to contact
 *    the customer themselves, with a message draft.
 * The delay for ordinary late orders stays in sales.preparation_watch (not repeated here).
 */
export default defineSkill({
  key: "sales.pickup_ready",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Orders ready for pickup", ar: "طلبات جاهزة للاستلام" },
  description: {
    en: "Reminds the team to mark a prepared order ready, with a one-tap prepared action, and tells you once when a ready order has not been collected, with a message draft to send yourself. Never messages customers.",
    ar: "يذكّر الفريق بتعليم الطلب المجهّز كجاهز مع إجراء جاهز بلمسة، ويبلّغك مرة عندما لا يُستلم طلب جاهز، مع مسودة رسالة لترسلها بنفسك. لا يراسل العملاء أبدًا.",
  },
  triggers_text: { en: "When orders are prepared or fulfilled, and every hour.", ar: "عند تجهيز الطلبات أو تنفيذها، وكل ساعة." },
  covers: ["sales.pickup_ready@1"],
  params: {
    mark_ready_after_hours: { type: "hours", min: 1, max: 72, default: 4, label: { en: "Remind to mark ready after", ar: "التذكير بتعليم الجاهزية بعد" }, help: { en: "Hours an order stays in preparation before the team is reminded to mark it ready.", ar: "الساعات التي يبقى فيها الطلب قيد التجهيز قبل تذكير الفريق." } },
    uncollected_after_days: { type: "integer", min: 1, max: 30, default: 3, label: { en: "Ready but not collected after", ar: "جاهز ولم يُستلم بعد" }, help: { en: "Days a ready order waits before you are told.", ar: "الأيام التي ينتظرها الطلب الجاهز قبل إبلاغك." } },
  },
  capabilities: ["orders.list", "memory.assignments.save"],
  events: ["foulad.order.preparation_changed", "order.fulfillment_created"],
  schedule: { every_minutes: 60 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const since = new Date(ctx.now.getTime() - 30 * dayMs).toISOString()
    const orders = (await pagedOrders(ctx, { fulfillment_status: "not_fulfilled", since }, { pages: 3 })).filter((o) => o.status !== "canceled")
    const breaches: Breach[] = []
    let next: Date | null = null
    const markAfter = Number(ctx.params.mark_ready_after_hours) * 36e5, collectAfter = Number(ctx.params.uncollected_after_days) * dayMs
    for (const o of orders) {
      const p = o.preparation ?? {}, label = orderLabel(o)
      if (o.preparation_status === "preparing" && p.preparing_at) {
        const due = new Date(new Date(p.preparing_at).getTime() + markAfter)
        if (due > ctx.now) { if (!next || due < next) next = due; continue }
        const advice: Advice = {
          what: fill({ en: "Order {n} has been in preparation for a while.", ar: "الطلب {n} قيد التجهيز منذ فترة." }, { n: label }),
          why: { en: "A customer waiting to collect an order cannot know it is ready until someone marks it.", ar: "العميل المنتظر لاستلام طلبه لا يعلم أنه جاهز حتى يعلّمه أحد." },
          recommend: { en: "If the order is ready, mark it ready now so the team and your records agree.", ar: "إن كان الطلب جاهزًا فعلّمه جاهزًا الآن ليتفق الفريق والسجلات." },
          specialist: "sales", action: { en: "Open the order and mark it ready.", ar: "افتح الطلب وعلّمه جاهزًا." }, target: { screen: "orders.detail", id: o.id },
          supporting: [fact("Order", "الطلب", label), fact("In preparation since", "قيد التجهيز منذ", String(p.preparing_at).slice(0, 16).replace("T", " "))],
          prepared: [{ id: "mark_ready", label: { en: "Mark the order ready", ar: "تعليم الطلب كجاهز" }, preview: { en: `Only if order ${label} is really ready: it will be marked ready for the customer and the team.`, ar: `فقط إن كان الطلب ${label} جاهزًا فعلًا: سيُعلَّم كجاهز للعميل وللفريق.` }, capability: "orders.ready", input: { order_id: o.id }, requires_approval: false, target: { screen: "orders.detail", id: o.id } }],
        }
        breaches.push({ subject_key: `mark_ready:${o.id}`, subject_type: "order", subject_id: o.id, severity: "info", data: { label, advice } })
      } else if (o.preparation_status === "ready" && p.ready_at) {
        const due = new Date(new Date(p.ready_at).getTime() + collectAfter)
        if (due > ctx.now) { if (!next || due < next) next = due; continue }
        const days = Math.floor((ctx.now.getTime() - new Date(p.ready_at).getTime()) / dayMs)
        const advice: Advice = {
          what: fill({ en: "Order {n} has been ready for {d} days and is not collected or dispatched.", ar: "الطلب {n} جاهز منذ {d} أيام ولم يُستلم أو يُرسل." }, { n: label, d: days }),
          why: { en: "Ready orders that sit tie up stock and leave a customer waiting without knowing.", ar: "الطلبات الجاهزة المتروكة تحجز المخزون وتترك العميل منتظرًا دون علم." },
          recommend: { en: "Contact the customer yourself to arrange collection or dispatch.", ar: "تواصل مع العميل بنفسك لترتيب الاستلام أو الإرسال." },
          specialist: "sales", action: { en: "Open the order and follow up.", ar: "افتح الطلب وتابع." }, target: { screen: "orders.detail", id: o.id },
          supporting: [fact("Order", "الطلب", label), fact("Ready since", "جاهز منذ", String(p.ready_at).slice(0, 10)), fact("Days waiting", "أيام الانتظار", days)],
          prepared: [followupTask({ id: "contact_for_collection", now: ctx.now, label: { en: "A task to contact the customer, with a message draft", ar: "مهمة للتواصل مع العميل مع مسودة رسالة" }, title: `Arrange collection of order ${label}`, detail: `Order ${label} has been ready for ${days} days. Contact the customer to arrange collection or dispatch.`, draft: draftOf("order_issue", { ref: label, issue: { en: ": it is ready and waiting for you", ar: ": إنه جاهز وبانتظارك" } }), priority: "normal", dueInDays: 1, target: { screen: "orders.detail", id: o.id } })],
        }
        breaches.push({ subject_key: `ready_uncollected:${o.id}`, subject_type: "order", subject_id: o.id, severity: "info", data: { label, advice } })
      }
    }
    return { breaches: breaches.slice(0, 25), next_check_at: next, decision: { orders_checked: orders.length, flagged: breaches.length } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "An order needs its ready status", ar: "طلب يحتاج حالة الجاهزية" }, many: (n) => ({ en: `${n} orders need their ready status`, ar: `${n} طلبات تحتاج حالة الجاهزية` }) }, eps, "info")
  },
})
