import { defineSkill } from "../engine"
import { dayMs, pagedOrders, orderLabel } from "../sales-kit"
import { aadvice, commerce, fact, isoWeekKey, obreach, onotice, otask } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: the operations view of the order backlog, as ONE weekly digest of ageing (how many open orders are older than 3, 7 and 14 days
 * and how many shipped orders are still not delivered after a week), never per order. Sara's preparation watch, delivery confirmation
 * and order exception skills keep the per-order alerts and customer-facing steps; this one tells the owner whether the backlog as a
 * whole is a problem, from orders placed (commerce data). Ages count from the order date.
 */
const OPEN = ["placed", "accepted", "preparing"]
export default defineSkill({
  key: "inventory.fulfilment_backlog",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Order backlog ageing", ar: "تقادم تراكم الطلبات" },
  description: {
    en: "Tells you when the pile of orders not yet ready or not yet delivered is getting old: how many are older than 3, 7 and 14 days, in one weekly summary.",
    ar: "ينبّهك عندما يبدأ تراكم الطلبات غير الجاهزة أو غير المسلَّمة بالتقادم: كم منها أقدم من 3 و7 و14 يومًا، في ملخص أسبوعي واحد.",
  },
  triggers_text: { en: "Daily check; one summary per week.", ar: "فحص يومي؛ ملخص واحد كل أسبوع." },
  covers: ["inventory.fulfilment_backlog@1"],
  params: {
    min_old_orders: { type: "integer", min: 1, max: 500, default: 3, label: { en: "Report when this many orders are older than 3 days", ar: "الإبلاغ عند وجود هذا العدد من الطلبات الأقدم من 3 أيام" }, help: { en: "Open orders not ready, counted from the order date.", ar: "الطلبات المفتوحة غير الجاهزة، من تاريخ الطلب." } },
    shipped_after_days: { type: "integer", min: 2, max: 60, default: 7, label: { en: "Shipped but not delivered after (days)", ar: "مشحون وغير مسلَّم بعد (أيام)" }, help: { en: "Counted from the order date.", ar: "من تاريخ الطلب." } },
  },
  capabilities: ["orders.list", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const since = new Date(ctx.now.getTime() - 60 * dayMs).toISOString()
    let open: any[], shipped: any[]
    try {
      open = (await pagedOrders(ctx, { fulfillment_status: "not_fulfilled", since }, { pages: 5 })).filter((o) => o.status !== "canceled" && OPEN.includes(o.preparation_status))
      shipped = (await pagedOrders(ctx, { fulfillment_status: "shipped", since }, { pages: 3 })).filter((o) => o.status !== "canceled")
    } catch { return { breaches: [], decision: { orders_available: false } } }
    const age = (o: any) => Math.floor((ctx.now.getTime() - new Date(o.created_at).getTime()) / dayMs)
    const over = (d: number) => open.filter((o) => age(o) >= d)
    const o3 = over(3), o7 = over(7), o14 = over(14)
    const sh = shipped.filter((o) => age(o) >= Number(ctx.params.shipped_after_days))
    if (o3.length < Number(ctx.params.min_old_orders) && !sh.length) return { breaches: [], decision: { open: open.length, flagged: false } }
    const oldest = [...open].sort((a, b) => age(b) - age(a)).slice(0, 8)
    const severe = o14.length > 0 || o7.length >= Number(ctx.params.min_old_orders)
    const advice = aadvice({
      what: { en: `${o3.length} open orders are older than 3 days (${o7.length} older than 7, ${o14.length} older than 14), and ${sh.length} shipped orders are not delivered after ${ctx.params.shipped_after_days} days.`, ar: `${o3.length} طلبات مفتوحة أقدم من 3 أيام (${o7.length} أقدم من 7 و${o14.length} أقدم من 14)، و${sh.length} طلبات مشحونة لم تُسلَّم بعد ${ctx.params.shipped_after_days} أيام.` },
      why: { en: "An ageing backlog means late deliveries, cancellations and complaints, and often a shortage of stock or hands.", ar: "تراكم الطلبات القديمة يعني تأخر التسليم وإلغاءات وشكاوى، وغالبًا نقصًا في المخزون أو الأيدي العاملة." },
      recommend: { en: "Clear the oldest orders first, and check whether stock or staffing is the cause. Per-order reminders come from your sales assistant.", ar: "عالج الطلبات الأقدم أولًا وتحقق إن كان السبب المخزون أو الطاقم. التذكيرات لكل طلب تأتي من مساعد المبيعات." },
      specialist: "sales", action: { en: "Open the orders list.", ar: "افتح قائمة الطلبات." }, target: { screen: "orders.list" },
      supporting: [commerce("Open, older than 3 days", "مفتوحة، أقدم من 3 أيام", o3.length), commerce("Open, older than 7 days", "مفتوحة، أقدم من 7 أيام", o7.length), commerce("Open, older than 14 days", "مفتوحة، أقدم من 14 يومًا", o14.length), commerce("Shipped, not delivered", "مشحونة وغير مسلَّمة", sh.length), ...(oldest.length ? [fact("Oldest", "الأقدم", oldest.slice(0, 4).map(orderLabel).join(", "))] : [])],
      prepared: [otask(ctx, { id: "clear_backlog", label: { en: "Add a task to clear the backlog", ar: "أضف مهمة لتصفية التراكم" }, title: "Clear the order backlog", detail: `Oldest open orders: ${oldest.map((o) => `${orderLabel(o)} (${age(o)} days)`).join(", ") || "none"}. Shipped and not delivered after ${ctx.params.shipped_after_days} days: ${sh.length}.`, priority: severe ? "high" : "normal", dueInDays: 2, target: { screen: "orders.list" } })],
    })
    const wk = isoWeekKey(ctx.now)
    const b: Breach = obreach(`fulfilment_backlog:${wk}`, "orders", wk, severe ? "warning" : "info", "Order backlog", advice, { buckets: { over_3d: o3.length, over_7d: o7.length, over_14d: o14.length, shipped_undelivered: sh.length } })
    return { breaches: [b], decision: { open: open.length, over_3d: o3.length, shipped_undelivered: sh.length } }
  },
  notice: onotice({ en: "Your order backlog is getting old", ar: "تراكم طلباتك يتقادم" }, () => ({ en: "Your order backlog is getting old", ar: "تراكم طلباتك يتقادم" })),
})
