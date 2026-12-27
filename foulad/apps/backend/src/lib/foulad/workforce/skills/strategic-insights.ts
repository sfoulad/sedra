import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { defineSkill } from "../engine"
import { adviceBody, type Advice, taskAction, fact } from "../advice"
import { fill, join } from "../text"
import { localDate, addDays } from "../../booking/time"
import type { L10n } from "../types"
import { reportIncomplete, sameCurrency } from "../../currency-totals"

/**
 * Khalid (manager): manager.strategic_insights. Once a month (the first days of the month, once per month) a short
 * narrative of how last month went against the month before, with up to three recommendations. The facts and the
 * deterministic highlights come only from reports.sales_summary; where Sedra AI is enabled for the business and its
 * credit controls admit the call (allow-list, per-business and platform ceilings, worst-case reservation) one extra
 * sentence of context is added, otherwise the deterministic result stands on its own. No AI is needed or paid for to
 * get the monthly summary. Nothing is said when there is too little data (default: fewer than 10 orders in the month).
 * The recommendation is recorded for people to accept or decline; nothing is executed.
 */
const r2 = (n: number) => Math.round(n * 100) / 100
const monthKey = (d: string) => d.slice(0, 7)

export default defineSkill({
  key: "manager.strategic_insights",
  version: "1.0.0",
  specialist: "manager",
  kind: "scheduled",
  title: { en: "Monthly insights", ar: "رؤى الشهر" },
  description: {
    en: "At the start of each month: how last month went compared with the month before, what stands out, and up to three recommendations. Based on your real sales; says nothing when there is too little data.",
    ar: "في بداية كل شهر: كيف كان الشهر الماضي مقارنة بالذي قبله، وما الذي يلفت الانتباه، وحتى ثلاث توصيات. مبني على مبيعاتك الفعلية؛ لا يقول شيئًا عند قلة البيانات.",
  },
  triggers_text: { en: "On the first days of each month.", ar: "في الأيام الأولى من كل شهر." },
  covers: ["manager.strategic_insights@1"],
  params: {
    time_of_day: { type: "time_of_day", default: "09:00", label: { en: "Delivery time", ar: "وقت الإرسال" }, help: { en: "In the business's time zone.", ar: "بتوقيت النشاط." } },
    min_orders: { type: "integer", min: 5, max: 500, default: 10, label: { en: "Orders needed in the month", ar: "الطلبات اللازمة في الشهر" }, help: { en: "Below this there is no summary.", ar: "دون هذا لا يُرسل ملخص." } },
    ai_assist: { type: "boolean", default: false, label: { en: "Add context from Sedra AI", ar: "إضافة سياق من ذكاء سيدرا" }, help: { en: "Used only where Sedra AI is enabled for your business and its budget allows; otherwise the standard summary is sent.", ar: "يُستخدم فقط حيث يكون ذكاء سيدرا مفعّلًا لنشاطك وتسمح ميزانيته؛ وإلا يُرسل الملخص المعتاد." } },
  },
  capabilities: ["reports.sales_summary", "memory.recommendations.propose"],
  events: [],
  schedule: { daily_at_param: "time_of_day" },
  async run(ctx) {
    const today = localDate(ctx.now, ctx.tenant.timezone)
    if (Number(today.slice(8, 10)) > 3) return { decision: { skipped: "not_the_start_of_the_month" } }
    const thisMonth = `${today.slice(0, 7)}-01`
    const prevMonthStart = `${addDays(thisMonth, -1).slice(0, 7)}-01`
    const prev2Start = `${addDays(prevMonthStart, -1).slice(0, 7)}-01`
    const month = monthKey(prevMonthStart)
    // Once per month: the schedule fires on each of the first days; only the first real delivery counts.
    const done = (await ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select 1 from foulad_workforce_run where tenant_id = ? and skill_key = 'manager.strategic_insights' and dry_run = false and status = 'succeeded' and decision->>'delivered' = 'true' and decision->>'month' = ? and deleted_at is null limit 1`, [ctx.tenant.id, month])).rows.length
    if (done && !ctx.run.dry_run) return { decision: { skipped: "already_delivered_this_month", month } }
    const range = (a: string, b: string) => ({ from: new Date(`${a}T00:00:00Z`).toISOString(), to: new Date(`${b}T00:00:00Z`).toISOString() })
    const [m1, m0]: any[] = await Promise.all([ctx.call("reports.sales_summary", range(prevMonthStart, thisMonth)), ctx.call("reports.sales_summary", range(prev2Start, prevMonthStart))])
    if (reportIncomplete(m1) || reportIncomplete(m0)) return { decision: { skipped: "incomplete_report", month } }
    if (m1?.mixed_currency === true || m0?.mixed_currency === true) return { decision: { skipped: "mixed_currency", month } }
    // Months that each sold in one currency, but different ones, are never compared (see sales-trend).
    if (m1?.currency_code && m0?.currency_code && !sameCurrency(m1.currency_code, m0.currency_code)) return { decision: { skipped: "mixed_currency", month } }
    const orders = Number(m1?.orders ?? 0)
    if (orders < Number(ctx.params.min_orders)) return { decision: { skipped: "not_enough_data", month, orders } }
    const cur = String(m1.currency_code ?? ctx.tenant.currency).toUpperCase()
    const rev = Number(m1.net_revenue), prevRev = Number(m0?.net_revenue ?? 0), prevOrders = Number(m0?.orders ?? 0)
    const change = prevRev > 0 ? Math.round(((rev - prevRev) / prevRev) * 100) : null
    const refundShare = Number(m1.revenue) > 0 ? Math.round((Number(m1.refunded) / Number(m1.revenue)) * 1000) / 10 : 0
    const top = (m1.top_products ?? []).slice(0, 3) as { title: string; revenue: number }[]
    const topShare = top.length && Number(m1.revenue) > 0 ? Math.round((top[0].revenue / Number(m1.revenue)) * 100) : null
    const lines: L10n[] = [fill({ en: "{m}: {o} orders, {r} {c} net sales{ch}.", ar: "{m}: {o} طلبات، صافي مبيعات {r} {c}{ch}." }, { m: month, o: orders, r: r2(rev), c: cur, ch: change === null ? "" : { en: ` (${change > 0 ? "+" : ""}${change}% vs the month before)`, ar: ` (${change > 0 ? "+" : ""}${change}% مقارنة بالشهر الذي قبله)` } })]
    const recs: Advice[] = []
    if (change !== null && change <= -15) recs.push({ what: { en: `Net sales fell ${Math.abs(change)}% against the month before.`, ar: `انخفض صافي المبيعات ${Math.abs(change)}% مقارنة بالشهر الذي قبله.` }, why: { en: "A lasting fall compounds month after month.", ar: "الانخفاض المستمر يتراكم شهرًا بعد شهر." }, recommend: { en: "Review what changed (stock, prices, promotions, website) and plan one promotion for this month.", ar: "راجع ما الذي تغيّر (المخزون والأسعار والعروض والموقع) وخطّط لعرض واحد هذا الشهر." }, specialist: "marketing", action: { en: "Open campaigns and plan one.", ar: "افتح الحملات وخطّط لواحدة." }, target: { screen: "campaigns.list" } })
    if (change !== null && change >= 15) recs.push({ what: { en: `Net sales grew ${change}% against the month before.`, ar: `ارتفع صافي المبيعات ${change}% مقارنة بالشهر الذي قبله.` }, why: { en: "Growth needs stock and capacity to continue.", ar: "يحتاج النمو إلى مخزون وطاقة ليستمر." }, recommend: { en: "Make sure your best sellers are stocked for the coming weeks.", ar: "تأكد من توفر الأكثر مبيعًا للأسابيع القادمة." }, specialist: "inventory", action: { en: "Open the inventory report.", ar: "افتح تقرير المخزون." }, target: { screen: "reports.inventory" } })
    if (refundShare >= 10) recs.push({ what: { en: `${refundShare}% of sales were refunded.`, ar: `${refundShare}% من المبيعات تم استردادها.` }, why: { en: "Refunds are lost revenue and often point to one fixable cause.", ar: "الاستردادات إيراد ضائع وغالبًا تشير إلى سبب واحد يمكن إصلاحه." }, recommend: { en: "Find the most refunded products and fix their description, quality or delivery.", ar: "حدّد المنتجات الأكثر استردادًا وأصلح وصفها أو جودتها أو توصيلها." }, specialist: "support", action: { en: "Open the sales report.", ar: "افتح تقرير المبيعات." }, target: { screen: "reports.sales" } })
    if (topShare !== null && topShare >= 50) recs.push({ what: { en: `One product, ${top[0].title}, brought ${topShare}% of sales.`, ar: `منتج واحد، ${top[0].title}، حقق ${topShare}% من المبيعات.` }, why: { en: "Relying on one product is risky if it runs out or its demand changes.", ar: "الاعتماد على منتج واحد محفوف بالمخاطر إن نفد أو تغيّر الطلب عليه." }, recommend: { en: "Promote a second product alongside it.", ar: "روّج لمنتج ثانٍ إلى جانبه." }, specialist: "marketing", action: { en: "Open your products.", ar: "افتح منتجاتك." }, target: { screen: "catalog.products" } })
    if (top.length) lines.push(fill({ en: "Best sellers: {t}.", ar: "الأكثر مبيعًا: {t}." }, { t: { en: top.map((x) => x.title).join(", "), ar: top.map((x) => x.title).join("، ") } }))
    if (!recs.length) lines.push({ en: "Nothing stands out this month; keep going.", ar: "لا شيء لافت هذا الشهر؛ واصل." })
    const facts = { month, orders, net_revenue: r2(rev), previous_net_revenue: r2(prevRev), previous_orders: prevOrders, change_percent: change, refund_share: refundShare, top: top.map((x) => x.title), recommendations: recs.length }
    const ai = await ctx.ai({ purpose: "recommendation", system: "You are a careful business advisor for a small shop. Write one short sentence of strategic context in English and Arabic using only the facts given. Do not invent numbers. Return JSON {\"en\": string, \"ar\": string}.", input: JSON.stringify(facts), max_output_tokens: 800, output_schema: { type: "object", properties: { en: { type: "string" }, ar: { type: "string" } }, required: ["en", "ar"] } }, { en: "", ar: "" })
    if (ai.ai) lines.push(ai.text)
    for (const r of recs.slice(0, 3)) {
      r.supporting = [fact("Month", "الشهر", month), fact("Orders", "الطلبات", orders), fact("Net sales", "صافي المبيعات", r2(rev))]
      r.prepared = [taskAction({ id: "monthly_followup", now: ctx.now, label: { en: "A task to act on this insight", ar: "مهمة للتصرف وفق هذه الرؤية" }, preview: { en: "A task is added to your work list, due in a week.", ar: "ستُضاف مهمة إلى قائمة عملك تستحق خلال أسبوع." }, title: r.what.en.slice(0, 120), detail: `${r.recommend.en} (${month})`, priority: "normal", dueInDays: 7, target: r.target })]
    }
    const body = join([...lines, ...recs.slice(0, 3).map((r) => adviceBody(r))])
    await ctx.notify({ severity: "info", title: { en: "Your monthly insights", ar: "رؤى الشهر" }, body, data: { advice: recs.slice(0, 3), prepared_actions: recs.slice(0, 3).flatMap((r, i) => (r.prepared ?? []).map((x) => ({ ...x, advice_index: i }))), supporting: recs.slice(0, 3).flatMap((r, i) => (r.supporting ?? []).map((x) => ({ ...x, advice_index: i }))), related_specialist: recs[0]?.specialist ?? null, kind: "monthly_insights", month } }, "owners", { kind: "insights", ai_assisted: ai.ai })
    for (const r of recs.slice(0, 3)) {
      const lang = ctx.tenant.default_locale, other = lang === "en" ? "ar" : "en"
      await ctx.tryCall("memory.recommendations.propose", { category: r.specialist === "marketing" ? "marketing" : "operations", title: r.what[lang].slice(0, 160), body: `${adviceBody(r)[lang]}\n\n${adviceBody(r)[other]}`.slice(0, 3900), evidence: [{ source: "reports.sales_summary", summary: `${month}: ${orders} orders, net ${r2(rev)} ${cur}; month before ${r2(prevRev)} ${cur}.`, as_of: ctx.now.toISOString() }], expires_at: new Date(ctx.now.getTime() + 30 * 864e5).toISOString() }, { idempotencyKey: `wf:insights:${ctx.tenant.id}:${month}:${r.specialist}:${r.what.en.slice(0, 20)}` })
    }
    return { decision: { ...facts, delivered: !ctx.run.dry_run, ai_assisted: ai.ai } }
  },
})
