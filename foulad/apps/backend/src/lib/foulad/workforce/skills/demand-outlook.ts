import { reportIncomplete } from "../../currency-totals"
import { defineSkill } from "../engine"
import { adviceNotice, fact, type Advice } from "../advice"
import { followupTask, ymd } from "../sales-kit"
import { fill } from "../text"

/**
 * Sara (sales): tomorrow's expected demand, once a day, from the business's own history. Same weekday over the last four
 * weeks (orders and revenue) and the appointments already confirmed for tomorrow. A moving average, no model, no AI. It
 * only speaks when there is enough history, and only asks for action when tomorrow looks clearly busier than usual.
 */
export default defineSkill({
  key: "sales.daily_demand_outlook",
  version: "1.0.0",
  specialist: "sales",
  kind: "scheduled",
  title: { en: "Tomorrow's demand", ar: "طلب الغد" },
  description: {
    en: "Each evening, estimates tomorrow's orders and revenue from the same weekday over the last four weeks, adds the appointments already booked, and prepares a task when tomorrow looks busier than usual.",
    ar: "كل مساء يقدّر طلبات الغد وإيراداته من اليوم نفسه من الأسبوع خلال آخر أربعة أسابيع، ويضيف المواعيد المحجوزة، ويجهّز مهمة عندما يبدو الغد أكثر ازدحامًا من المعتاد.",
  },
  triggers_text: { en: "Once a day.", ar: "مرة في اليوم." },
  covers: ["sales.daily_demand_outlook@1"],
  params: {
    time_of_day: { type: "time_of_day", default: "18:00", label: { en: "Delivery time", ar: "وقت الإرسال" }, help: { en: "In the business's time zone.", ar: "بتوقيت النشاط." } },
    busy_above_pct: { type: "percentage", min: 10, max: 200, default: 30, label: { en: "Busy when above typical by", ar: "مزدحم عند تجاوز المعتاد بنسبة" }, help: { en: "Tomorrow's expected orders against the typical same day.", ar: "طلبات الغد المتوقعة مقابل اليوم المعتاد." } },
  },
  capabilities: ["reports.sales_summary", "bookings.calendar", "memory.assignments.save"],
  events: [],
  schedule: { daily_at_param: "time_of_day" },
  async run(ctx) {
    const tomorrow = new Date(ctx.now.getTime() + 864e5), dow = tomorrow.getUTCDay()
    const s: any = await ctx.call("reports.sales_summary", { from: new Date(ctx.now.getTime() - 29 * 864e5).toISOString(), to: ctx.now.toISOString() })
    if (reportIncomplete(s)) return { decision: { judged: false, reason: "incomplete_report" } }
    if (s.mixed_currency === true) return { decision: { judged: false, reason: "mixed_currency" } }
    const same = (s.by_day ?? []).filter((d: any) => new Date(`${d.day}T00:00:00Z`).getUTCDay() === dow && d.day !== ymd(ctx.now))
    if (same.length < 3) return { decision: { judged: false, reason: "not_enough_history", same_weekday_days: same.length } }
    const avgOrders = same.reduce((a: number, d: any) => a + Number(d.orders), 0) / same.length
    const avgRev = same.reduce((a: number, d: any) => a + Number(d.revenue), 0) / same.length
    const typical = (s.by_day ?? []).length ? (s.by_day as any[]).reduce((a, d) => a + Number(d.orders), 0) / (s.by_day as any[]).length : 0
    const cal: any = await ctx.tryCall("bookings.calendar", { view: "day", date: ymd(tomorrow) })
    const booked = cal.ok ? (cal.data?.bookings ?? []).filter((b: any) => b.status === "confirmed" || b.status === "pending_confirmation").length : null
    const busy = typical > 0 && avgOrders > typical * (1 + Number(ctx.params.busy_above_pct) / 100)
    const cur = String(s.currency_code ?? ctx.tenant.currency).toUpperCase()
    const advice: Advice = {
      what: fill({ en: "Tomorrow, expect about {o} orders (about {r} {c}){b}.", ar: "غدًا، توقّع نحو {o} طلبات (نحو {r} {c}){b}." }, { o: Math.round(avgOrders), r: Math.round(avgRev), c: cur, b: booked === null ? "" : { en: ` and ${booked} appointments booked`, ar: ` و${booked} مواعيد محجوزة` } }),
      why: busy ? { en: "That is clearly busier than a typical day, so preparation and staffing matter.", ar: "هذا أكثر ازدحامًا بوضوح من اليوم المعتاد لذا يهمّ التجهيز وعدد الموظفين." } : { en: "It is in line with a typical day.", ar: "يتوافق مع يوم معتاد." },
      recommend: busy ? { en: "Check stock and staffing for tomorrow.", ar: "تحقق من المخزون والموظفين للغد." } : { en: "Nothing to prepare beyond the usual.", ar: "لا شيء للتحضير فوق المعتاد." },
      specialist: "sales", action: { en: "Open orders.", ar: "افتح الطلبات." }, target: { screen: "orders.list" },
      supporting: [fact("Same weekday, average orders", "متوسط الطلبات في اليوم نفسه", Math.round(avgOrders * 10) / 10, "commerce_estimate"), fact("Typical day, average orders", "متوسط الطلبات في اليوم المعتاد", Math.round(typical * 10) / 10, "commerce_estimate"), ...(booked === null ? [] : [fact("Appointments booked", "مواعيد محجوزة", booked)])],
      prepared: busy ? [followupTask({ id: "prepare_busy_day", now: ctx.now, label: { en: "A task to prepare for a busy day", ar: "مهمة للتحضير ليوم مزدحم" }, title: "Prepare for a busy day tomorrow", detail: `Tomorrow looks busier than usual (about ${Math.round(avgOrders)} orders against ${Math.round(typical)} on a typical day). Check stock and who is working.`, priority: "normal", dueInDays: 1, target: { screen: "orders.list" } })] : undefined,
    }
    const n = adviceNotice({ one: { en: "Tomorrow's outlook", ar: "توقعات الغد" }, many: () => ({ en: "Tomorrow's outlook", ar: "توقعات الغد" }) }, [{ data: { advice } }], "info")!
    await ctx.notify({ ...n, requires_action: busy }, "managers_and_owners", { kind: "demand_outlook" })
    return { decision: { judged: true, expected_orders: Math.round(avgOrders), typical_orders: Math.round(typical), busy, appointments: booked, delivered: !ctx.run.dry_run } }
  },
})
