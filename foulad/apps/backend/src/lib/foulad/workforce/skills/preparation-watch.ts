import { defineSkill } from "../engine"
import { HOURS, fill, listOf } from "../text"
import type { Breach } from "../types"

const OPEN_STEPS = ["placed", "accepted", "preparing"]
const PAGE = 100
const MAX_PAGES = 5
const LOOKBACK_DAYS = 30

/**
 * Sara (sales): preparation deadline and fulfilment backlog. Consolidates sales.preparation_deadline and the overdue
 * part of sales.fulfilment_backlog (the backlog count stays in the daily briefing). An order not ready within the
 * merchant's preparation time opens one episode: the team is told once and a "prepare order" task is added; still not
 * ready after the escalation delay, the owners are told once. Ready, fulfilled or canceled orders resolve it.
 */
export default defineSkill({
  key: "sales.preparation_watch",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Order preparation watch", ar: "متابعة تجهيز الطلبات" },
  description: {
    en: "Tells the team once when an order is not ready within the preparation time, adds a task to prepare it, and escalates to the owners if it is still waiting.",
    ar: "يبلّغ الفريق مرة واحدة عندما لا يكون الطلب جاهزًا خلال وقت التجهيز، ويضيف مهمة لتجهيزه، ويصعّد الأمر إلى المالكين إذا بقي متأخرًا.",
  },
  triggers_text: { en: "When orders are placed, prepared, fulfilled or canceled, at each order's deadline, and every 30 minutes.", ar: "عند تسجيل الطلبات أو تجهيزها أو تنفيذها أو إلغائها، وعند موعد كل طلب، وكل 30 دقيقة." },
  covers: ["sales.preparation_deadline@1", "sales.fulfilment_backlog@1"],
  params: {
    prepare_within_hours: { type: "hours", min: 1, max: 168, default: 24, label: { en: "Prepare orders within", ar: "تجهيز الطلبات خلال" }, help: { en: "An order not ready after this time since it was placed is overdue.", ar: "يُعدّ الطلب متأخرًا إذا لم يكن جاهزًا بعد هذه المدة من تسجيله." } },
    escalate_after_hours: { type: "hours", min: 1, max: 168, default: 24, label: { en: "Escalate overdue orders after", ar: "تصعيد الطلبات المتأخرة بعد" }, help: { en: "Owners are told once if an overdue order is still not ready after this further time.", ar: "يُبلَّغ المالكون مرة واحدة إذا بقي الطلب المتأخر غير جاهز بعد هذه المدة الإضافية." } },
  },
  capabilities: ["orders.list", "memory.assignments.save"],
  events: ["order.placed", "order.canceled", "order.fulfillment_created", "foulad.order.preparation_changed"],
  schedule: { every_minutes: 30 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const within = Number(ctx.params.prepare_within_hours) * 3600e3
    const esc = Number(ctx.params.escalate_after_hours) * 3600e3
    const since = new Date(ctx.now.getTime() - LOOKBACK_DAYS * 864e5).toISOString()
    const orders: any[] = []
    for (let p = 0; p < MAX_PAGES; p++) {
      const r: any = await ctx.call("orders.list", { fulfillment_status: "not_fulfilled", since, limit: PAGE, offset: p * PAGE })
      orders.push(...(r.orders ?? []))
      if ((r.orders ?? []).length < PAGE) break
    }
    const breaches: Breach[] = []
    let next: Date | null = null
    let waiting = 0
    for (const o of orders) {
      if (o.status === "canceled" || !OPEN_STEPS.includes(o.preparation_status)) continue
      waiting++
      const deadline = new Date(new Date(o.created_at).getTime() + within)
      if (deadline > ctx.now) { if (!next || deadline < next) next = deadline; continue }
      const escalateAt = new Date(deadline.getTime() + esc)
      if (escalateAt > ctx.now && (!next || escalateAt < next)) next = escalateAt
      breaches.push({
        subject_key: `order_preparation:${o.id}`, subject_type: "order", subject_id: o.id, severity: "warning",
        data: { label: `#${o.display_id}`, display_id: o.display_id, placed_at: o.created_at, step: o.preparation_status, deadline: deadline.toISOString() },
        escalations: [{ level: 1, at: escalateAt, to: "owners" }],
      })
    }
    return { breaches, next_check_at: next, decision: { orders_checked: orders.length, waiting_preparation: waiting, overdue: breaches.length, prepare_within_hours: ctx.params.prepare_within_hours } }
  },
  notice(ctx, kind, eps) {
    const nums = listOf(eps.map((e: any) => String(e.data?.label ?? e.subject_id)), 5)
    if (kind === "opened") return {
      severity: "warning",
      title: { en: eps.length === 1 ? `Order ${eps[0].data?.label} is overdue` : `${eps.length} orders are overdue`, ar: eps.length === 1 ? `الطلب ${eps[0].data?.label} متأخر` : `${eps.length} طلبات متأخرة` },
      body: fill({ en: "Not ready within {h}: {nums}. A preparation task was added.", ar: "لم تجهز خلال {h}: {nums}. أُضيفت مهمة للتجهيز." }, { h: HOURS(Number(ctx.params.prepare_within_hours)), nums }),
    }
    if (kind === "escalated") return {
      severity: "warning", title: { en: "Orders still not ready", ar: "طلبات ما زالت غير جاهزة" },
      body: fill({ en: "Still waiting after the preparation time and a further {h}: {nums}.", ar: "ما زالت تنتظر بعد وقت التجهيز و{h} إضافية: {nums}." }, { h: HOURS(Number(ctx.params.escalate_after_hours)), nums }),
    }
    return null
  },
  task(_ctx, e) {
    const n = String(e.data?.label ?? e.subject_id)
    return { priority: "high", title: { en: `Prepare order ${n}`, ar: `جهّز الطلب ${n}` }, detail: { en: `Order ${n} is past its preparation time. Mark it ready (or fulfil or cancel it); this task closes by itself when it is ready.`, ar: `تجاوز الطلب ${n} وقت التجهيز. علّمه جاهزًا (أو نفّذه أو ألغه)؛ تُغلق هذه المهمة تلقائيًا عند جاهزيته.` } }
  },
})
