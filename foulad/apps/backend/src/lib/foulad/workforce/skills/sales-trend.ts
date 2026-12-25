import { defineSkill } from "../engine"
import { adviceNotice, adviceRecommendation, fact, type Advice } from "../advice"
import { dayMs, isoWeek } from "../sales-kit"
import { fill } from "../text"
import { reportIncomplete, sameCurrency } from "../../currency-totals"

/**
 * Sara (sales): weekly growth or decline, rolling 7 days against the 7 before. Complements Khalid's single-day anomaly
 * watch: this speaks about a sustained change. Commerce figures (labelled as estimates), one episode per direction and
 * ISO week, resolves when the change falls back inside the threshold. Reads only.
 */
export default defineSkill({
  key: "sales.sales_trend",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Sales trend", ar: "اتجاه المبيعات" },
  description: {
    en: "Compares the last 7 days with the 7 before and tells you once when revenue or orders move clearly up or down, with the best-selling products behind it.",
    ar: "يقارن آخر 7 أيام بالسبعة قبلها ويبلّغك مرة عندما تتحرك الإيرادات أو الطلبات بوضوح صعودًا أو هبوطًا، مع المنتجات الأكثر مبيعًا وراء ذلك.",
  },
  triggers_text: { en: "Every 12 hours.", ar: "كل 12 ساعة." },
  covers: ["sales.sales_trend@1"],
  params: {
    change_pct: { type: "percentage", min: 5, max: 200, default: 20, label: { en: "Change worth reporting", ar: "التغيّر الجدير بالإبلاغ" }, help: { en: "Revenue change between the two weeks.", ar: "تغيّر الإيرادات بين الأسبوعين." } },
    min_orders: { type: "integer", min: 1, max: 500, default: 5, label: { en: "Minimum orders in the earlier week", ar: "أدنى طلبات في الأسبوع السابق" }, help: { en: "Below this the comparison is too small to trust.", ar: "أقل من هذا تكون المقارنة صغيرة جدًا." } },
  },
  capabilities: ["reports.sales_summary", "memory.recommendations.propose"],
  events: [],
  schedule: { every_minutes: 720 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const end = ctx.now.getTime()
    const [a, b]: any[] = await Promise.all([
      ctx.call("reports.sales_summary", { from: new Date(end - 7 * dayMs).toISOString(), to: new Date(end).toISOString() }),
      ctx.call("reports.sales_summary", { from: new Date(end - 14 * dayMs).toISOString(), to: new Date(end - 7 * dayMs).toISOString() }),
    ])
    if (reportIncomplete(a) || reportIncomplete(b)) return { breaches: [], decision: { judged: false, reason: "incomplete_report" } }
    if (a?.mixed_currency === true || b?.mixed_currency === true) return { breaches: [], decision: { judged: false, reason: "mixed_currency" } }
    // Two periods that each sold in ONE currency, but not the same one (default currency changed, a currency retired): their
    // revenues are different units and are never compared. A period with no orders has no currency and does not block.
    if (a?.currency_code && b?.currency_code && !sameCurrency(a.currency_code, b.currency_code)) return { breaches: [], decision: { judged: false, reason: "mixed_currency" } }
    const cur = Number(a.revenue ?? a.total_revenue ?? 0), prev = Number(b.revenue ?? b.total_revenue ?? 0)
    const curN = Number(a.orders ?? a.order_count ?? 0), prevN = Number(b.orders ?? b.order_count ?? 0)
    if (prevN < Number(ctx.params.min_orders) || prev <= 0) return { breaches: [], decision: { judged: false, reason: "not_enough_history", earlier_orders: prevN } }
    const pct = Math.round(((cur - prev) / prev) * 100)
    const direction = pct >= Number(ctx.params.change_pct) ? "up" : pct <= -Number(ctx.params.change_pct) ? "down" : null
    if (!direction) return { breaches: [], decision: { judged: true, change_pct: pct } }
    const cc = String(a.currency_code ?? ctx.tenant.currency ?? "").toUpperCase()
    const top = (a.top_products ?? []).slice(0, 3)
    const names = top.map((p: any) => p.title).join(", ")
    const advice: Advice = {
      what: direction === "up"
        ? fill({ en: "Sales are up {p}% this week ({c} {cur} against {prev}).", ar: "المبيعات ارتفعت {p}% هذا الأسبوع ({cur} {c} مقابل {prev})." }, { p: pct, c: cc, cur: Math.round(cur), prev: Math.round(prev) })
        : fill({ en: "Sales are down {p}% this week ({c} {cur} against {prev}).", ar: "المبيعات انخفضت {p}% هذا الأسبوع ({cur} {c} مقابل {prev})." }, { p: Math.abs(pct), c: cc, cur: Math.round(cur), prev: Math.round(prev) }),
      why: direction === "up" ? { en: names ? `Led by ${names}. Make sure stock keeps up.` : "Make sure stock keeps up.", ar: names ? `بقيادة ${names}. تأكد أن المخزون يواكب.` : "تأكد أن المخزون يواكب." } : { en: "A sustained drop, not a single bad day.", ar: "انخفاض مستمر وليس يومًا سيئًا واحدًا." },
      recommend: direction === "up" ? { en: "Check stock of the leading products and keep what works.", ar: "تحقق من مخزون المنتجات الرائدة وحافظ على ما ينجح." } : { en: "Review what changed (prices, stock, promotions) and consider a recovery offer for your best customers.", ar: "راجع ما تغيّر (الأسعار، المخزون، العروض) وفكّر في عرض استعادة لأفضل عملائك." },
      specialist: "sales", action: { en: "Open the sales report.", ar: "افتح تقرير المبيعات." }, target: { screen: "reports.sales" },
      supporting: [fact("Revenue, last 7 days", "الإيرادات، آخر 7 أيام", `${Math.round(cur)} ${cc}`, "commerce_estimate"), fact("Revenue, 7 days before", "الإيرادات، 7 أيام قبلها", `${Math.round(prev)} ${cc}`, "commerce_estimate"), fact("Orders", "الطلبات", `${curN} / ${prevN}`, "commerce_estimate")],
    }
    return { breaches: [{ subject_key: `sales_trend:${direction}:${isoWeek(ctx.now)}`, subject_type: "business", subject_id: ctx.tenantId, severity: direction === "down" ? "warning" : "info", data: { label: "Sales trend", advice, direction, pct } }], decision: { judged: true, change_pct: pct, direction } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "Sales trend this week", ar: "اتجاه المبيعات هذا الأسبوع" }, many: () => ({ en: "Sales trend this week", ar: "اتجاه المبيعات هذا الأسبوع" }) }, eps)
  },
  recommend: (_ctx, e) => (e.data?.direction === "down" && e.data?.advice ? adviceRecommendation("operations", e.data.advice, [{ source: "reports.sales_summary", summary: `Revenue ${e.data.pct}% against the previous 7 days` }]) : null),
})
