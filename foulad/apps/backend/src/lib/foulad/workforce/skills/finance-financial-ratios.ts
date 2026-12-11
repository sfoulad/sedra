import { defineSkill } from "../engine"
import { fact } from "../advice"
import { acct, addDays, erpReport, monthOf, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import { computeRatios } from "../finance-ratios"

/**
 * Zain: financial ratios and health indicators for the last 90 days, from the ledger. Each ratio shows its formula and components;
 * one that cannot be computed from the books is "not available", never zero. Cost of sales is read only from an account the books
 * name as cost of goods sold or cost of sales: without one, gross margin, days to pay suppliers and cash cover are not available.
 * Thresholds are guidance, shown with each ratio. Raised once a month when any indicator is at risk.
 */
export default defineSkill({
  key: "finance.financial_ratios",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Financial health indicators", ar: "مؤشرات الصحة المالية" },
  description: {
    en: "Works out margins, how fast customers pay, how well your short-term bills are covered and how much cash cover you have, from your accounting books, and tells you once a month when any is at risk. Each shows its formula.",
    ar: "يحسب الهوامش وسرعة سداد العملاء وتغطية التزاماتك القصيرة ومدة تغطية النقد من دفاترك المحاسبية، ويبلّغك مرة شهريًا عند وجود خطر. يعرض كل مؤشر معادلته.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.financial_ratios@1"],
  params: {},
  capabilities: ["finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10), from = addDays(today, -89)
    const pl = await erpReport(ctx, "profit_and_loss", { from, to: today })
    if (!pl) return { breaches: [], decision: { ledger_available: false } }
    const bs = await erpReport(ctx, "balance_sheet", { period: "today" })
    const cf = await erpReport(ctx, "cash_flow", { from, to: today })
    const rc = await erpReport(ctx, "receivables", { period: "today" })
    const pay = await erpReport(ctx, "payables", { period: "today" })
    const inv = await erpReport(ctx, "inventory_valuation", { period: "today" })
    const cur = pl.currency
    const exp: any[] = pl.data.expenses ?? []
    const cogsRows = exp.filter((e) => /cost of (goods sold|sales)/i.test(String(e.account)))
    const cogs = cogsRows.length ? cogsRows.reduce((s, e) => s + num(e.amount), 0) : null
    const totalExp = num(pl.data.total_expenses)
    const sum = (rows: any[] | undefined, k: string) => (rows ? rows.reduce((s, r) => s + num(r[k]), 0) : NaN)
    const n = (v: number) => (Number.isFinite(v) ? v : null)
    const ratios = computeRatios({
      days: 90, revenue: n(num(pl.data.total_income)), cost_of_sales: cogs, operating_expenses: cogs !== null && Number.isFinite(totalExp) ? totalExp - cogs : null, net_income: n(num(pl.data.net_profit)),
      cash: cf ? n(num(cf.data.closing_cash)) : null, receivables: rc ? n(num(rc.data.total_outstanding)) : null, inventory: inv ? n(num(inv.data.total_value)) : null,
      payables: pay ? n(sum(pay.data.invoices, "outstanding")) : null, total_liabilities: bs ? n(num(bs.data.total_liabilities)) : null, equity: bs ? n(num(bs.data.total_equity)) : null,
    })
    const risk = ratios.filter((r) => r.status === "risk"), watch = ratios.filter((r) => r.status === "watch")
    const decision = { ledger_available: true, currency: cur, ratios: ratios.map((r) => ({ key: r.key, value: r.value, status: r.status })) }
    if (!risk.length) return { breaches: [], decision }
    const shown = [...risk, ...watch].slice(0, 6)
    const advice = zadvice({
      what: { en: `${risk.length} financial indicator${risk.length > 1 ? "s are" : " is"} at risk: ${risk.map((r) => `${r.label.en} ${r.value}${r.unit === "percent" ? "%" : r.unit === "days" ? " days" : ""}`).join("; ")}.`, ar: `${risk.length} من المؤشرات المالية في خطر: ${risk.map((r) => `${r.label.ar} ${r.value}${r.unit === "percent" ? "%" : r.unit === "days" ? " يومًا" : ""}`).join("؛ ")}.` },
      why: { en: "These are guidance thresholds for a typical small business over the last 90 days, not accounting advice; each shows how it was computed.", ar: "هذه حدود إرشادية لنشاط صغير نموذجي خلال آخر 90 يومًا وليست نصيحة محاسبية؛ ويوضح كل مؤشر طريقة حسابه." },
      recommend: { en: "Review the indicators at risk with your accountant, starting with collections and costs.", ar: "راجع المؤشرات المعرّضة للخطر مع محاسبك بدءًا بالتحصيل والتكاليف." },
      action: { en: "Open the reports.", ar: "افتح التقارير." }, target: { screen: "finance.reports" },
      supporting: shown.map((r) => fact(r.label.en, r.label.ar, r.value === null ? "Not available" : `${r.value}${r.unit === "percent" ? "%" : r.unit === "days" ? " days" : ""} (${r.status})`, "accounting")),
      prepared: [ztask(ctx, { id: "review_ratios", label: { en: "Add a task to review the indicators", ar: "أضف مهمة لمراجعة المؤشرات" }, title: "Review financial health indicators", detail: risk.map((r) => r.label.en).join("; "), dueInDays: 5 })],
    })
    return { breaches: [zbreach(`ratios:${monthOf(ctx.now)}`, "ratios", monthOf(ctx.now), "warning", "Ratios", advice, { ratios })], decision }
  },
  notice: znotice({ en: "A financial indicator is at risk", ar: "مؤشر مالي في خطر" }, (n) => ({ en: `${n} financial health warnings`, ar: `${n} تنبيهات صحة مالية` })),
})
