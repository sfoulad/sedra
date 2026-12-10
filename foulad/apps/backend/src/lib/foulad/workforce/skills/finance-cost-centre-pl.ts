import { defineSkill } from "../engine"
import { acct, addDays, erpReport, money, monthOf, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import type { Breach } from "../types"

/**
 * Zain: profit by cost centre (department, branch or project) for the last 90 days, from the ledger. Flags a cost centre making a
 * loss and a large share of spending not assigned to any cost centre. Silent without a ledger or without cost centres in use.
 */
export default defineSkill({
  key: "finance.cost_centre_pl",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Profit by cost centre", ar: "الربح حسب مركز التكلفة" },
  description: {
    en: "Watches each department, branch or project for losses over the last three months and for spending that is not assigned to any of them, from your accounting books.",
    ar: "يراقب كل قسم أو فرع أو مشروع بحثًا عن خسائر خلال الأشهر الثلاثة الأخيرة وعن مصروفات غير موزعة على أيٍّ منها، من دفاترك المحاسبية.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.cost_centre_pl@1"],
  params: {
    min_loss: { type: "integer", min: 1, max: 1000000, default: 100, label: { en: "Smallest loss to flag", ar: "أصغر خسارة للتنبيه" }, help: { en: "Cost centres losing less than this (business currency) are not flagged.", ar: "لا تُنبَّه مراكز التكلفة التي تخسر أقل من هذا المبلغ (بعملة النشاط)." } },
    unassigned_pct: { type: "integer", min: 10, max: 100, default: 40, label: { en: "Unassigned spending to flag (%)", ar: "نسبة غير الموزع للتنبيه (%)" }, help: { en: "Flag when this share of spending has no cost centre (only when cost centres are in use).", ar: "تنبيه عندما تكون هذه النسبة من المصروفات بلا مركز تكلفة (فقط عند استخدام المراكز)." } },
  },
  capabilities: ["finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const rep = await erpReport(ctx, "cost_center_pl", { from: addDays(today, -89), to: today })
    if (!rep) return { breaches: [], decision: { ledger_available: false } }
    const rows: any[] = (rep.data.rows ?? []).map((r: any) => ({ name: String(r.cost_center), income: num(r.income), expenses: num(r.expenses), net: num(r.net) })).filter((r: any) => Number.isFinite(r.net))
    const used = rows.filter((r) => r.name !== "(none)")
    if (!used.length) return { breaches: [], decision: { ledger_available: true, cost_centres_in_use: false } }
    const cur = rep.currency, breaches: Breach[] = []
    for (const r of used.filter((x) => -x.net >= Number(ctx.params.min_loss)).sort((a, b) => a.net - b.net).slice(0, 5)) {
      const advice = zadvice({
        what: { en: `${r.name} lost ${money(-r.net, cur)} in the last 90 days (income ${money(r.income, cur)}, expenses ${money(r.expenses, cur)}).`, ar: `${r.name} خسر ${money(-r.net, cur)} خلال آخر 90 يومًا (الدخل ${money(r.income, cur)}، المصروفات ${money(r.expenses, cur)}).` },
        why: { en: "A department or branch that keeps losing money should be understood early: costs, pricing or volume.", ar: "القسم أو الفرع الذي يخسر باستمرار يجب فهم سببه مبكرًا: التكاليف أو الأسعار أو الحجم." },
        recommend: { en: "Review its biggest costs and compare with the previous quarter.", ar: "راجع أكبر تكاليفه وقارنها بالربع السابق." },
        action: { en: "Open the cost centre report.", ar: "افتح تقرير مراكز التكلفة." }, target: { screen: "finance.reports" },
        supporting: [acct("Income", "الدخل", money(r.income, cur)), acct("Expenses", "المصروفات", money(r.expenses, cur)), acct("Result", "النتيجة", money(r.net, cur))],
        prepared: [ztask(ctx, { id: "review_cost_centre", label: { en: "Add a task to review this cost centre", ar: "أضف مهمة لمراجعة مركز التكلفة" }, title: `Review ${r.name}`, detail: `Loss of ${money(-r.net, cur)} over 90 days.`, priority: "normal", dueInDays: 5 })],
      })
      breaches.push(zbreach(`cost_centre:${r.name}:${monthOf(ctx.now)}`, "cost_centre", r.name, "warning", r.name, advice))
    }
    const none = rows.find((r) => r.name === "(none)")
    const totalExp = rows.reduce((s, r) => s + (Number.isFinite(r.expenses) ? r.expenses : 0), 0)
    if (none && totalExp > 0 && (none.expenses / totalExp) * 100 >= Number(ctx.params.unassigned_pct)) {
      const share = Math.round((none.expenses / totalExp) * 100)
      const advice = zadvice({
        what: { en: `${share}% of your spending (${money(none.expenses, cur)}) is not assigned to any cost centre.`, ar: `${share}% من مصروفاتك (${money(none.expenses, cur)}) غير موزعة على أي مركز تكلفة.` },
        why: { en: "Cost centre results are only reliable when most spending is assigned to one.", ar: "نتائج مراكز التكلفة لا يُعتمد عليها إلا عندما تُوزَّع معظم المصروفات على مراكزها." },
        recommend: { en: "Assign the larger unassigned expenses to their department or branch.", ar: "وزّع المصروفات الأكبر غير الموزعة على قسمها أو فرعها." },
        action: { en: "Open the cost centre report.", ar: "افتح تقرير مراكز التكلفة." }, target: { screen: "finance.reports" },
        supporting: [acct("Unassigned spending", "مصروفات غير موزعة", money(none.expenses, cur)), acct("Total spending", "إجمالي المصروفات", money(totalExp, cur))],
        prepared: [ztask(ctx, { id: "assign_cost_centres", label: { en: "Add a task to assign cost centres", ar: "أضف مهمة لتوزيع مراكز التكلفة" }, title: "Assign expenses to cost centres", detail: `${share}% of spending has no cost centre.`, dueInDays: 7 })],
      })
      breaches.push(zbreach(`cost_centre_unassigned:${monthOf(ctx.now)}`, "cost_centre", "(none)", "info", "(none)", advice))
    }
    return { breaches, decision: { ledger_available: true, cost_centres_in_use: true, flagged: breaches.length } }
  },
  notice: znotice({ en: "A cost centre needs a look", ar: "مركز تكلفة يحتاج نظرة" }, (n) => ({ en: `${n} cost centre findings`, ar: `${n} ملاحظات على مراكز التكلفة` })),
})
