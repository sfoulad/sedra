import { reportIncomplete } from "../../currency-totals"
import { defineSkill } from "../engine"
import { adviceNotice, adviceRecommendation, type Advice, fact } from "../advice"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Khalid (manager): manager.sales_anomaly_watch. Compares yesterday's sales with the same weekday over the four weeks
 * before it (statistics, no AI) and tells the owners once when yesterday was unusually low or unusually high, with a
 * recommendation. A drop is a risk (checkout, stock, traffic); a spike is an opportunity (what sold, is there stock).
 * Needs real history: nothing is said until the last 28 days hold enough orders (default 20). While an unusual day
 * persists on the following days no new notice is sent. The daily briefing keeps its own one-line sales-drop flag.
 */
const DAY = 864e5
const ymd = (d: Date) => d.toISOString().slice(0, 10)

export default defineSkill({
  key: "manager.sales_anomaly_watch",
  version: "1.0.0",
  specialist: "manager",
  kind: "monitor",
  title: { en: "Unusual sales days", ar: "أيام المبيعات غير المعتادة" },
  description: {
    en: "Tells you once when yesterday's sales were unusually low or high compared with the same weekday in recent weeks, with what to check. Says nothing until there is enough history.",
    ar: "يبلّغك مرة واحدة عندما تكون مبيعات الأمس منخفضة أو مرتفعة على غير المعتاد مقارنة بنفس اليوم في الأسابيع الأخيرة، مع ما يجب فحصه. لا يقول شيئًا قبل توفر سجل كافٍ.",
  },
  triggers_text: { en: "Every day at the chosen time.", ar: "كل يوم في الوقت المختار." },
  covers: ["manager.sales_anomaly_watch@1"],
  params: {
    check_time: { type: "time_of_day", default: "09:30", label: { en: "Check time", ar: "وقت الفحص" }, help: { en: "In the business's time zone.", ar: "بتوقيت النشاط." } },
    sensitivity: { type: "integer", min: 2, max: 4, default: 2, label: { en: "How unusual (2 = more alerts, 4 = fewer)", ar: "درجة الشذوذ (2 تنبيهات أكثر، 4 أقل)" }, help: { en: "Higher means only very unusual days are raised.", ar: "كلما ارتفعت لم تُرفع إلا الأيام الشاذة جدًا." } },
    min_orders: { type: "integer", min: 10, max: 500, default: 20, label: { en: "Orders needed first", ar: "الطلبات اللازمة أولًا" }, help: { en: "Orders in the last 28 days before any judgement.", ar: "عدد الطلبات في آخر 28 يومًا قبل أي حكم." } },
  },
  capabilities: ["reports.sales_summary", "memory.recommendations.propose"],
  events: [],
  schedule: { daily_at_param: "check_time" },
  notify: "owners",
  async evaluate(ctx) {
    const end = new Date(Math.floor(ctx.now.getTime() / DAY) * DAY)
    const r: any = await ctx.call("reports.sales_summary", { from: new Date(end.getTime() - 29 * DAY).toISOString(), to: ctx.now.toISOString() })
    if (reportIncomplete(r)) return { breaches: [], decision: { judged: false, reason: "incomplete_report" } }
    if (r?.mixed_currency === true) return { breaches: [], decision: { judged: false, reason: "mixed_currency" } }
    const by = new Map<string, { orders: number; revenue: number }>((r?.by_day ?? []).map((d: any) => [d.day, { orders: Number(d.orders), revenue: Number(d.revenue) }]))
    const history = [...by.entries()].filter(([d]) => d < ymd(end) && d >= ymd(new Date(end.getTime() - 28 * DAY))).reduce((n, [, v]) => n + v.orders, 0)
    if (history < Number(ctx.params.min_orders)) return { breaches: [], decision: { judged: false, reason: "not_enough_history", orders_28d: history } }
    const y = ymd(new Date(end.getTime() - DAY))
    const yv = by.get(y) ?? { orders: 0, revenue: 0 }
    const samples = [1, 2, 3, 4].map((k) => by.get(ymd(new Date(end.getTime() - DAY - 7 * k * DAY)))?.revenue ?? 0)
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length
    if (!(mean > 0) || samples.filter((x) => x > 0).length < 3) return { breaches: [], decision: { judged: false, reason: "not_enough_same_weekday_history", orders_28d: history } }
    const sd = Math.max(Math.sqrt(samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length), mean * 0.15)
    const k = Number(ctx.params.sensitivity), cur = String(r?.currency_code ?? ctx.tenant.currency).toUpperCase()
    const change = Math.round(((yv.revenue - mean) / mean) * 100)
    const breaches: Breach[] = []
    const base = { yesterday: yv.revenue, typical: Math.round(mean * 1000) / 1000, change_percent: change, orders_yesterday: yv.orders, currency: cur, day: y }
    if (yv.revenue < mean - k * sd && yv.revenue < mean * 0.5) {
      const advice: Advice = {
        what: fill({ en: "Yesterday's sales were {c}% below a normal day like it: {y} {cur} against about {m} {cur}.", ar: "كانت مبيعات الأمس أقل بنسبة {c}% من يوم عادي مماثل: {y} {cur} مقابل نحو {m} {cur}." }, { c: Math.abs(change), y: yv.revenue, m: Math.round(mean), cur }),
        why: { en: "A sudden drop can mean a problem customers hit (checkout, payment, stock or the website), and every day it continues costs sales.", ar: "قد يعني الانخفاض المفاجئ مشكلة تواجه العملاء (الدفع أو المخزون أو الموقع) وكل يوم يستمر فيه يكلّفك مبيعات." },
        recommend: { en: "Place a test order, check that products are in stock and that the website is published, then look at what changed.", ar: "جرّب طلبًا تجريبيًا وتأكد من توفر المنتجات ونشر الموقع ثم راجع ما الذي تغيّر." },
        specialist: "sales", action: { en: "Open your orders and your website status.", ar: "افتح طلباتك وحالة موقعك." }, target: { screen: "orders.list" },
        prepared: [{
          id: "comeback_draft", label: { en: "A draft 10% comeback code to review", ar: "رمز عودة بخصم 10% كمسودة للمراجعة" },
          preview: { en: "A draft discount code of 10% will be created. It stays off until you turn it on.", ar: "سيُنشأ رمز خصم بنسبة 10% كمسودة ويبقى متوقفًا حتى تفعّله." },
          capability: "promotions.create", input: { code: `BACK10-${y.slice(5, 7)}${y.slice(8, 10)}`, type: "percentage", value: 10, activate: false }, requires_approval: false, target: { screen: "campaigns.list" },
        }],
      }
      advice.supporting = [fact(`Yesterday (${cur})`, `الأمس (${cur})`, yv.revenue), fact(`Typical day (${cur})`, `يوم معتاد (${cur})`, Math.round(mean)), fact("Orders yesterday", "طلبات الأمس", yv.orders)]
      breaches.push({ subject_key: "sales_anomaly:drop", subject_type: "sales_day", subject_id: y, severity: "warning", data: { label: `Sales drop ${y}`, advice, kind: "drop", ...base } })
    } else if (yv.revenue > mean + k * sd && yv.revenue > mean * 1.5 && yv.orders >= 3) {
      const advice: Advice = {
        what: fill({ en: "Yesterday's sales were {c}% above a normal day like it: {y} {cur} against about {m} {cur}.", ar: "كانت مبيعات الأمس أعلى بنسبة {c}% من يوم عادي مماثل: {y} {cur} مقابل نحو {m} {cur}." }, { c: Math.abs(change), y: yv.revenue, m: Math.round(mean), cur }),
        why: { en: "Something worked. If the best sellers run out you lose the momentum.", ar: "هناك ما نجح. إن نفدت المنتجات الأكثر مبيعًا ضاع الزخم." },
        recommend: { en: "Check the stock of your top sellers and repeat what worked.", ar: "افحص مخزون الأكثر مبيعًا وكرّر ما نجح." },
        specialist: "inventory", action: { en: "Open the inventory report and your top products.", ar: "افتح تقرير المخزون وأفضل منتجاتك." }, target: { screen: "reports.inventory" },
      }
      breaches.push({ subject_key: "sales_anomaly:spike", subject_type: "sales_day", subject_id: y, severity: "info", data: { label: `Sales spike ${y}`, advice, kind: "spike", ...base } })
    }
    return { breaches, decision: { judged: true, ...base, orders_28d: history } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    const up = eps.some((e: any) => e.data?.kind === "spike")
    return adviceNotice(up ? { one: { en: "Sales were unusually high yesterday", ar: "كانت المبيعات مرتفعة على غير المعتاد أمس" }, many: (n) => ({ en: `${n} unusual sales days`, ar: `${n} أيام مبيعات غير معتادة` }) } : { one: { en: "Sales were unusually low yesterday", ar: "كانت المبيعات منخفضة على غير المعتاد أمس" }, many: (n) => ({ en: `${n} unusual sales days`, ar: `${n} أيام مبيعات غير معتادة` }) }, eps, up ? "info" : "warning")
  },
  recommend(_ctx, ep) {
    const a = ep.data?.advice as Advice | undefined
    if (!a) return null
    return adviceRecommendation(ep.data.kind === "spike" ? "merchandising" : "operations", a, [{ source: "reports.sales_summary", summary: `${ep.data.day}: ${ep.data.yesterday} ${ep.data.currency} from ${ep.data.orders_yesterday} orders; the same weekday over the previous four weeks averaged ${ep.data.typical}.` }])
  },
})
