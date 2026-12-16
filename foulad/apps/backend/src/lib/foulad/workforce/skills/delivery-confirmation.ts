import { defineSkill } from "../engine"
import { adviceNotice, fact, type Advice } from "../advice"
import { dayMs, followupTask, orderLabel, pagedOrders } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): a shipment with no delivery recorded after a number of days. A delay is NEVER treated as delivery: the
 * advice tells the merchant to check with the customer or courier, and the prepared "mark delivered" action is a
 * confirmation the merchant makes only when the goods actually arrived (the preview says so; the app must show it
 * before running). Sara never marks anything delivered by herself and the capability is a person's action.
 */
export default defineSkill({
  key: "sales.delivery_confirmation",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Delivery confirmation", ar: "تأكيد التسليم" },
  description: {
    en: "Tells you once when a shipped order has no delivery recorded after a few days, with a task to check with the customer or courier. You confirm delivery only if it really happened; a delay is never treated as delivery.",
    ar: "يبلّغك مرة واحدة عندما لا يُسجَّل تسليم لطلب مشحون بعد بضعة أيام، مع مهمة للتحقق من العميل أو شركة الشحن. تؤكد التسليم فقط إن تم فعلًا، والتأخير لا يُعدّ تسليمًا أبدًا.",
  },
  triggers_text: { en: "Every 3 hours.", ar: "كل 3 ساعات." },
  covers: ["sales.delivery_confirmation@1"],
  params: {
    confirm_after_days: { type: "integer", min: 1, max: 30, default: 5, label: { en: "Check after", ar: "التحقق بعد" }, help: { en: "Days after shipping with no delivery recorded.", ar: "عدد الأيام بعد الشحن دون تسجيل تسليم." } },
  },
  capabilities: ["orders.list", "orders.get", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 180 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const after = Number(ctx.params.confirm_after_days) * dayMs
    const since = new Date(ctx.now.getTime() - 45 * dayMs).toISOString()
    const orders = [...await pagedOrders(ctx, { fulfillment_status: "shipped", since }, { pages: 2 }), ...await pagedOrders(ctx, { fulfillment_status: "partially_shipped", since }, { pages: 1 })].filter((o) => o.status !== "canceled")
    const breaches: Breach[] = []
    let next: Date | null = null
    for (const o of orders.slice(0, 40)) {
      const full: any = await ctx.tryCall("orders.get", { id: o.id })
      if (!full.ok) continue
      for (const f of full.data?.fulfillments ?? []) {
        if (!f.shipped_at || f.delivered_at || f.canceled_at) continue
        const due = new Date(new Date(f.shipped_at).getTime() + after)
        if (due > ctx.now) { if (!next || due < next) next = due; continue }
        const label = orderLabel(o)
        const days = Math.floor((ctx.now.getTime() - new Date(f.shipped_at).getTime()) / dayMs)
        const advice: Advice = {
          what: fill({ en: "Order {n} was shipped {d} days ago and no delivery is recorded.", ar: "الطلب {n} شُحن قبل {d} أيام ولا يوجد تسجيل لتسليمه." }, { n: label, d: days }),
          why: { en: "An unconfirmed delivery leaves the order open in your reports and may hide a lost parcel.", ar: "التسليم غير المؤكد يُبقي الطلب مفتوحًا في تقاريرك وقد يخفي طردًا مفقودًا." },
          recommend: { en: "Check with the customer or the courier first. Confirm delivery only if the goods arrived.", ar: "تحقق من العميل أو شركة الشحن أولًا. أكّد التسليم فقط إن وصلت البضاعة." },
          specialist: "sales", action: { en: "Open the order and confirm delivery when you know it arrived.", ar: "افتح الطلب وأكّد التسليم عندما تتأكد من وصوله." }, target: { screen: "orders.detail", id: o.id },
          supporting: [fact("Order", "الطلب", label), fact("Shipped", "تاريخ الشحن", String(f.shipped_at).slice(0, 10)), fact("Days since shipping", "أيام منذ الشحن", days)],
          prepared: [
            followupTask({ id: "check_delivery", now: ctx.now, label: { en: "A task to check this delivery", ar: "مهمة للتحقق من هذا التسليم" }, title: `Check delivery of order ${label}`, detail: `Order ${label} was shipped ${days} days ago with no delivery recorded. Ask the customer or the courier. Confirm delivery on the order only once you know the goods arrived.`, priority: "normal", dueInDays: 1, target: { screen: "orders.detail", id: o.id } }),
            {
              id: "confirm_delivered", capability: "orders.delivery.mark_delivered", input: { order_id: o.id, fulfillment_id: f.id }, requires_approval: false, target: { screen: "orders.detail", id: o.id },
              label: { en: "I confirm it was delivered", ar: "أؤكد أنه سُلّم" },
              preview: { en: `Only if you know the goods reached the customer: order ${label} will be marked delivered. A delay alone is not delivery.`, ar: `فقط إن كنت تعلم أن البضاعة وصلت للعميل: سيُعلَّم الطلب ${label} كمُسلَّم. التأخير وحده ليس تسليمًا.` },
            },
          ],
        }
        if (!breaches.some((b) => b.subject_key === `delivery_unconfirmed:${f.id}`)) breaches.push({ subject_key: `delivery_unconfirmed:${f.id}`, subject_type: "fulfillment", subject_id: f.id, severity: "info", data: { label, advice, order_id: o.id, days } })
      }
    }
    return { breaches: breaches.slice(0, 20), next_check_at: next, decision: { shipped_orders: orders.length, unconfirmed: breaches.length, confirm_after_days: ctx.params.confirm_after_days } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A shipment has no delivery recorded", ar: "شحنة بلا تسجيل تسليم" }, many: (n) => ({ en: `${n} shipments have no delivery recorded`, ar: `${n} شحنات بلا تسجيل تسليم` }) }, eps, "info")
  },
})
