import { defineSkill } from "../engine"
import { acct, daysBetween, erpReport, money, monthOf, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"

/**
 * Zain: the shape of what the business owes suppliers (ageing), once per month while it is a concern: a large share overdue or
 * anything very old. The per-bill reminders belong to finance.supplier_bills_due; this skill reads the whole book. Silent without a ledger.
 */
export default defineSkill({
  key: "finance.payables_ageing",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Supplier payables ageing", ar: "أعمار مستحقات الموردين" },
  description: {
    en: "Watches how much you owe suppliers and how old it is, from your accounting books, and tells you once a month when too much is overdue.",
    ar: "يراقب ما عليك للموردين ومدى قِدمه من دفاترك المحاسبية، ويبلّغك مرة شهريًا عندما يكون المتأخر كبيرًا.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.payables_ageing@1"],
  params: {
    overdue_share_pct: { type: "integer", min: 5, max: 100, default: 30, label: { en: "Overdue share to flag (%)", ar: "نسبة المتأخر للتنبيه (%)" }, help: { en: "Flag when this share of what you owe suppliers is overdue.", ar: "تنبيه عندما تكون هذه النسبة مما عليك للموردين متأخرة." } },
    very_old_days: { type: "integer", min: 30, max: 365, default: 60, label: { en: "Very old (days)", ar: "قديم جدًا (أيام)" }, help: { en: "Any bill overdue longer than this is flagged.", ar: "تُنبَّه أي فاتورة متأخرة أكثر من هذه المدة." } },
  },
  capabilities: ["finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const rep = await erpReport(ctx, "payables", { period: "today" })
    if (!rep) return { breaches: [], decision: { ledger_available: false } }
    const open = (rep.data.invoices ?? []).filter((b: any) => num(b.outstanding) > 0 && b.due_date)
    const total = open.reduce((s: number, b: any) => s + num(b.outstanding), 0)
    const overdue = open.filter((b: any) => String(b.due_date).slice(0, 10) < today)
    const overdueSum = overdue.reduce((s: number, b: any) => s + num(b.outstanding), 0)
    const oldest = overdue.reduce((m: number, b: any) => Math.max(m, daysBetween(String(b.due_date), today)), 0)
    const share = total > 0 ? (overdueSum / total) * 100 : 0
    const cur = rep.currency
    const decision = { ledger_available: true, total: Math.round(total * 1000) / 1000, overdue: Math.round(overdueSum * 1000) / 1000, oldest_overdue_days: oldest, share_pct: Math.round(share) }
    if (!(total > 0) || !(share >= Number(ctx.params.overdue_share_pct) || oldest >= Number(ctx.params.very_old_days))) return { breaches: [], decision }
    const advice = zadvice({
      what: { en: `You owe suppliers ${money(total, cur)}; ${money(overdueSum, cur)} (${Math.round(share)}%) is overdue, the oldest by ${oldest} days.`, ar: `عليك للموردين ${money(total, cur)}؛ منها ${money(overdueSum, cur)} (${Math.round(share)}%) متأخر، وأقدمها ${oldest} يومًا.` },
      why: { en: "Growing overdue supplier balances risk supply, credit terms and your standing with suppliers.", ar: "تراكم المستحقات المتأخرة للموردين يهدد التوريد وشروط الائتمان ومكانتك لديهم." },
      recommend: { en: "Agree a payment plan for the oldest bills and pay them in order of age as cash allows.", ar: "اتفق على خطة سداد للفواتير الأقدم وادفعها بالترتيب حسب العمر وبقدر السيولة." },
      action: { en: "Open the payables report.", ar: "افتح تقرير المستحقات." }, target: { screen: "finance.reports" },
      supporting: [acct("Owed to suppliers", "المستحق للموردين", money(total, cur)), acct("Overdue", "المتأخر", money(overdueSum, cur)), acct("Oldest overdue (days)", "أقدم تأخر (أيام)", String(oldest))],
      prepared: [ztask(ctx, { id: "review_payables", label: { en: "Add a task to review supplier payments", ar: "أضف مهمة لمراجعة مدفوعات الموردين" }, title: "Review overdue supplier bills", detail: `${money(overdueSum, cur)} overdue of ${money(total, cur)} owed. Oldest ${oldest} days.`, priority: "high", dueInDays: 3 })],
    })
    return { breaches: [zbreach(`payables_ageing:${monthOf(ctx.now)}`, "payables", monthOf(ctx.now), oldest >= 90 ? "critical" : "warning", "Payables", advice)], decision }
  },
  notice: znotice({ en: "Supplier balances are getting old", ar: "أرصدة الموردين تتقادم" }, (n) => ({ en: `${n} payables warnings`, ar: `${n} تنبيهات مستحقات` })),
})
