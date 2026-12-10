import { defineSkill } from "../engine"
import { adviceNotice, adviceRecommendation, fact, type Advice } from "../advice"
import { dayMs, monthKey } from "../sales-kit"
import { fill } from "../text"

/**
 * Sara (sales): how much of the last 30 days of sales went out as discounts, and which code carries most of it.
 * Commerce figures only (labelled as estimates); product margin needs ERP cost data and is reported as blocked, not guessed.
 */
export default defineSkill({
  key: "sales.discount_impact",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Discount impact", ar: "أثر الخصومات" },
  description: {
    en: "Tells you once a month when discounts take a large share of sales, and which discount code carries most of it. Uses order figures, not product margins.",
    ar: "يبلّغك مرة في الشهر عندما تستحوذ الخصومات على حصة كبيرة من المبيعات وأي رمز خصم يحمل أغلبها. يستخدم أرقام الطلبات لا هوامش المنتجات.",
  },
  triggers_text: { en: "Every 24 hours.", ar: "كل 24 ساعة." },
  covers: ["sales.discount_impact@1"],
  params: { discount_share_pct: { type: "percentage", min: 1, max: 80, default: 15, label: { en: "Discount share worth a look", ar: "حصة الخصم التي تستحق النظر" }, help: { en: "Discounts as a share of sales before discount.", ar: "الخصومات كنسبة من المبيعات قبل الخصم." } } },
  capabilities: ["promotions.performance", "reports.sales_summary", "memory.recommendations.propose"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const from = new Date(ctx.now.getTime() - 30 * dayMs).toISOString(), to = ctx.now.toISOString()
    const [p, s]: any[] = await Promise.all([ctx.tryCall("promotions.performance", { from, to }), ctx.call("reports.sales_summary", { from, to })])
    if (!p.ok) return { breaches: [], decision: { judged: false, reason: "promotions_unavailable" } }
    const codes = ((p.data?.promotions ?? p.data?.codes ?? p.data ?? []) as any[]).map((c) => ({ code: c.code ?? c.id, amount: Number(c.discount_total ?? 0) })).filter((c) => c.amount > 0)
    const discount = codes.reduce((a, c) => a + c.amount, 0)
    const revenue = Number(s.revenue ?? s.total_revenue ?? 0)
    if (revenue <= 0 || discount <= 0) return { breaches: [], decision: { judged: true, discount: 0 } }
    const share = Math.round((discount / (revenue + discount)) * 100)
    if (share < Number(ctx.params.discount_share_pct)) return { breaches: [], decision: { judged: true, share_pct: share } }
    const top = codes.sort((a, b) => b.amount - a.amount)[0]
    const cc = String(s.currency_code ?? ctx.tenant.currency ?? "").toUpperCase()
    const advice: Advice = {
      what: fill({ en: "Discounts took {p}% of sales in the last 30 days ({a} {c}).", ar: "استحوذت الخصومات على {p}% من المبيعات خلال آخر 30 يومًا ({a} {c})." }, { p: share, a: Math.round(discount), c: cc }),
      why: { en: `The code ${top.code} accounts for most of it. Deep or constant discounts train customers to wait for them.`, ar: `الرمز ${top.code} يحمل أغلبها. الخصومات العميقة أو الدائمة تعوّد العملاء على انتظارها.` },
      recommend: { en: "Check whether that code brings new customers or only discounts sales you would have made anyway.", ar: "تحقق هل يجلب هذا الرمز عملاء جددًا أم يخفّض مبيعات كانت ستتم على أي حال." },
      specialist: "sales", action: { en: "Open promotions.", ar: "افتح العروض." }, target: { screen: "promotions.list" },
      supporting: [fact("Discount share", "حصة الخصم", `${share}%`, "commerce_estimate"), fact("Largest code", "أكبر رمز", String(top.code), "commerce_estimate"), fact("Margin per product", "الهامش لكل منتج", "Needs accounting cost data")],
    }
    return { breaches: [{ subject_key: `discount_impact:${monthKey(ctx.now)}`, subject_type: "business", subject_id: ctx.tenantId, severity: "info", data: { label: "Discount impact", advice, share } }], decision: { judged: true, share_pct: share } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "Discounts are taking a large share of sales", ar: "الخصومات تستحوذ على حصة كبيرة من المبيعات" }, many: () => ({ en: "Discounts are taking a large share of sales", ar: "الخصومات تستحوذ على حصة كبيرة من المبيعات" }) }, eps)
  },
  recommend: (_ctx, e) => (e.data?.advice ? adviceRecommendation("marketing", e.data.advice, [{ source: "promotions.performance", summary: `Discounts ${e.data.share}% of sales in 30 days` }]) : null),
})
