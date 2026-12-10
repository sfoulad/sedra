import { defineSkill } from "../engine"
import { adviceNotice, adviceRecommendation, fact, taskAction, type Advice } from "../advice"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Khalid (manager): the owner's financial position from the business's own accounting ledger. Every figure is an
 * authoritative ERP report passed through finance.erp_report (profit_and_loss, cash_flow, commitments,
 * receivables_ageing, budget_vs_actual); nothing is recomputed here and every fact is labelled `accounting`.
 * A business without an active ledger gets no finding at all: an unavailable report is never shown as zero.
 * Complements manager.financial_health_watch (instalments, sync, refunds). Prepared actions are tasks only; nothing
 * moves money or contacts anyone.
 */
type R = { ok: boolean; data?: any }
const num = (v: unknown) => (v === null || v === undefined || v === "" ? NaN : Number(v))
const fmt = (v: unknown, cur: string) => (Number.isFinite(num(v)) ? `${num(v).toFixed(3)} ${cur}`.trim() : "-")

/** The expense category a budget belongs to, only when its name says so plainly; otherwise no budget change is proposed. */
function budgetCategory(name: string): "rent" | "utilities" | "salaries" | "marketing" | "supplies" | "bank_fees" | "other" | null {
  const n = name.toLowerCase()
  if (/\brent\b|\blease\b/.test(n)) return "rent"
  if (/utilit|electric|water\b/.test(n)) return "utilities"
  if (/salar|payroll|wages/.test(n)) return "salaries"
  if (/market|advert/.test(n)) return "marketing"
  if (/suppl/.test(n)) return "supplies"
  if (/bank/.test(n)) return "bank_fees"
  return null
}

export default defineSkill({
  key: "manager.ledger_financial_insights",
  version: "1.0.0",
  specialist: "manager",
  kind: "monitor",
  title: { en: "Financial position", ar: "المركز المالي" },
  description: {
    en: "From your accounting books, tells you once about a loss this month, commitments larger than your cash, a large share of customer balances overdue, and budgets nearly used up, with the figures and a task for each. Silent without accounting.",
    ar: "من دفاترك المحاسبية، يبلّغك مرة عن خسارة هذا الشهر، والتزامات تفوق سيولتك، وحصة كبيرة من أرصدة العملاء المتأخرة، وميزانيات أوشكت على النفاد، مع الأرقام ومهمة لكل منها. صامت بدون محاسبة.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["manager.ledger_financial_insights@1"],
  params: {
    overdue_share: { type: "percentage", min: 5, max: 90, default: 30, label: { en: "Overdue customer balances above", ar: "أرصدة العملاء المتأخرة فوق" }, help: { en: "Share of customer balances more than 60 days past due.", ar: "حصة أرصدة العملاء المتأخرة أكثر من 60 يومًا." } },
    budget_used: { type: "percentage", min: 50, max: 150, default: 90, label: { en: "Budget used above", ar: "الميزانية المستخدمة فوق" }, help: { en: "Share of a yearly budget already spent.", ar: "حصة الميزانية السنوية المصروفة." } },
    min_income: { type: "integer", min: 0, max: 1000000, default: 100, label: { en: "Income needed before judging a loss", ar: "الدخل اللازم قبل الحكم على خسارة" }, help: { en: "Month-to-date income in the business currency.", ar: "دخل الشهر حتى الآن بعملة النشاط." } },
  },
  capabilities: ["finance.erp_report", "memory.assignments.save", "memory.recommendations.propose"],
  events: [],
  schedule: { every_minutes: 360 },
  notify: "owners",
  async evaluate(ctx) {
    const breaches: Breach[] = []
    const decision: Record<string, unknown> = {}
    const get = async (report: string, extra: Record<string, unknown> = {}): Promise<any | null> => {
      const r = (await ctx.tryCall("finance.erp_report", { report, ...extra })) as R
      return r.ok && r.data?.available === true ? r.data : null
    }
    const [pl, cash, commit, ageing] = await Promise.all([
      get("profit_and_loss", { period: "this_month" }), get("cash_flow", { period: "this_month" }),
      get("commitments", { period: "today" }), get("receivables_ageing", { period: "today" }),
    ])
    const budget = await get("budget_vs_actual", { period: "this_year" })
    decision.available = { profit_and_loss: !!pl, cash_flow: !!cash, commitments: !!commit, receivables_ageing: !!ageing, budget_vs_actual: !!budget }
    const cur = String(pl?.currency ?? cash?.currency ?? commit?.currency ?? ageing?.currency ?? ctx.tenant.currency ?? "").toUpperCase()
    const month = ctx.now.toISOString().slice(0, 7)
    const show = (v: unknown) => fmt(v, cur)
    const tdy = (id: string, label: { en: string; ar: string }, detail: string, screen = "finance.reports") =>
      taskAction({ id, now: ctx.now, label, preview: { en: "A task is added to your work list, due in three days.", ar: "ستُضاف مهمة إلى قائمة عملك تستحق خلال ثلاثة أيام." }, title: label.en, detail, priority: "high", dueInDays: 3, target: { screen } })

    // 1. A loss this month (authoritative profit and loss, month to date).
    const income = num(pl?.data?.total_income), net = num(pl?.data?.net_profit)
    if (pl && Number.isFinite(net) && net < 0 && income >= Number(ctx.params.min_income) && ctx.now.getUTCDate() >= 5) {
      const advice: Advice = {
        what: fill({ en: "Your books show a loss of {n} {c} so far this month.", ar: "تُظهر دفاترك خسارة قدرها {n} {c} حتى الآن هذا الشهر." }, { n: Math.abs(net).toFixed(3), c: cur }),
        why: { en: "Expenses recorded this month are higher than income recorded this month.", ar: "المصروفات المسجلة هذا الشهر أعلى من الدخل المسجل هذا الشهر." },
        recommend: { en: "Review the largest expenses and whether any belong to another period.", ar: "راجع أكبر المصروفات وهل يعود بعضها لفترة أخرى." },
        specialist: "finance", action: { en: "Open the profit and loss report.", ar: "افتح تقرير الأرباح والخسائر." }, target: { screen: "finance.reports", id: "profit_and_loss" },
        supporting: [fact("Income, this month", "الدخل، هذا الشهر", show(income), "accounting"), fact("Expenses, this month", "المصروفات، هذا الشهر", show(pl.data.total_expenses), "accounting"), fact("Net result", "النتيجة الصافية", show(net), "accounting")],
        prepared: [tdy("review_expenses", { en: "A task to review this month's expenses", ar: "مهمة لمراجعة مصروفات هذا الشهر" }, `Books show a loss of ${Math.abs(net).toFixed(3)} ${cur} month to date (income ${show(income)}, expenses ${show(pl.data.total_expenses)}). Review the largest expenses.`)],
      }
      breaches.push({ subject_key: `ledger:loss:${month}`, subject_type: "accounting", subject_id: "profit_and_loss", severity: "warning", data: { label: "Loss this month", advice } })
    }
    // 2. Commitments larger than the cash on hand.
    const commitments = num(commit?.data?.total_commitments), closing = num(cash?.data?.closing_cash)
    if (commit && cash && Number.isFinite(commitments) && Number.isFinite(closing) && commitments > 0 && commitments > closing) {
      const advice: Advice = {
        what: fill({ en: "Money you owe and have ordered ({m} {c}) is more than the cash in your books ({k} {c}).", ar: "المبالغ المستحقة عليك والمطلوبة ({m} {c}) تفوق النقد في دفاترك ({k} {c})." }, { m: commitments.toFixed(3), k: closing.toFixed(3), c: cur }),
        why: { en: "You may not be able to pay suppliers on time unless customers pay first.", ar: "قد لا تتمكن من الدفع للموردين في موعده ما لم يدفع العملاء أولًا." },
        recommend: { en: "Collect overdue customer balances first and agree payment dates with suppliers.", ar: "حصّل أرصدة العملاء المتأخرة أولًا واتفق على مواعيد الدفع مع الموردين." },
        specialist: "finance", action: { en: "Open the cash flow report.", ar: "افتح تقرير التدفق النقدي." }, target: { screen: "finance.reports", id: "cash_flow" },
        supporting: [fact("Unpaid bills", "فواتير غير مدفوعة", show(commit.data.payables_outstanding), "accounting"), fact("Open purchase orders", "أوامر شراء مفتوحة", show(commit.data.open_purchase_orders_total), "accounting"), fact("Total commitments", "إجمالي الالتزامات", show(commitments), "accounting"), fact("Cash and bank", "النقد والبنك", show(closing), "accounting")],
        prepared: [tdy("plan_cash", { en: "A task to plan payments against cash", ar: "مهمة لتخطيط الدفعات مقابل النقد" }, `Commitments ${show(commitments)} exceed cash ${show(closing)}. Collect overdue customer balances and agree supplier payment dates.`)],
      }
      breaches.push({ subject_key: `ledger:commitments_exceed_cash:${month}`, subject_type: "accounting", subject_id: "commitments", severity: "warning", data: { label: "Commitments exceed cash", advice } })
    }
    // 3. A large share of customer balances long overdue.
    const t = ageing?.data?.totals, total = num(t?.total), old = num(t?.d61_90) + num(t?.d90_plus)
    if (ageing && Number.isFinite(total) && total > 0 && Number.isFinite(old) && (old / total) * 100 >= Number(ctx.params.overdue_share)) {
      const pct = Math.round((old / total) * 100)
      const advice: Advice = {
        what: fill({ en: "{p}% of what customers owe you ({o} of {t} {c}) is more than 60 days overdue.", ar: "{p}% مما يدين به عملاؤك ({o} من {t} {c}) متأخر أكثر من 60 يومًا." }, { p: pct, o: old.toFixed(3), t: total.toFixed(3), c: cur }),
        why: { en: "The older a balance gets the less likely it is collected.", ar: "كلما قدم الرصيد قلّ احتمال تحصيله." },
        recommend: { en: "Contact the customers with the oldest balances; Sara prepares the follow-up for each.", ar: "تواصل مع العملاء أصحاب أقدم الأرصدة؛ تجهّز سارة المتابعة لكل منهم." },
        specialist: "sales", action: { en: "Open receivables.", ar: "افتح الذمم المدينة." }, target: { screen: "finance.invoices" },
        supporting: [fact("Owed by customers", "مستحق على العملاء", show(total), "accounting"), fact("61 to 90 days", "من 61 إلى 90 يومًا", show(t.d61_90), "accounting"), fact("Over 90 days", "أكثر من 90 يومًا", show(t.d90_plus), "accounting")],
        prepared: [tdy("chase_old_balances", { en: "A task to chase the oldest balances", ar: "مهمة لتحصيل أقدم الأرصدة" }, `${pct}% of customer balances (${old.toFixed(3)} of ${total.toFixed(3)} ${cur}) are over 60 days overdue. Contact the customers with the oldest balances.`, "finance.invoices")],
      }
      breaches.push({ subject_key: `ledger:overdue_receivables:${month}`, subject_type: "accounting", subject_id: "receivables_ageing", severity: "warning", data: { label: "Old customer balances", advice, share: pct } })
    }
    // 4. Budgets nearly or fully used (year to date, from the fiscal year start).
    for (const b of (budget?.data?.rows ?? []).slice(0, 50)) {
      const used = num(b.used_percent)
      if (!Number.isFinite(used) || used < Number(ctx.params.budget_used)) continue
      const name = String(b.budget ?? b.cost_center ?? b.account ?? "Budget")
      // The real variance and where the year is heading: spending so far against the year elapsed, then what to do about it.
      const yearStart = Date.UTC(ctx.now.getUTCFullYear(), 0, 1), elapsed = Math.max(1, (ctx.now.getTime() - yearStart) / 864e5)
      const yearDays = ((Date.UTC(ctx.now.getUTCFullYear() + 1, 0, 1) - yearStart) / 864e5)
      const annual = num(b.budget_annual), spent = num(b.actual), remaining = num(b.remaining)
      const projected = Number.isFinite(spent) ? (spent / elapsed) * yearDays : NaN
      const over = Number.isFinite(projected) && Number.isFinite(annual) ? projected - annual : NaN
      const monthsLeft = Math.max(0.5, (yearDays - elapsed) / (yearDays / 12))
      const monthly = Number.isFinite(remaining) && remaining > 0 ? remaining / monthsLeft : 0
      const currentMonthly = Number.isFinite(spent) ? spent / Math.max(1, elapsed / (yearDays / 12)) : NaN
      const category = budgetCategory(name)
      const raiseTo = Number.isFinite(projected) ? Math.ceil(projected / 10) * 10 : NaN
      const advice: Advice = {
        what: fill({ en: "{n} has used {u}% of its yearly budget.", ar: "استخدمت {n} {u}% من ميزانيتها السنوية." }, { n: name, u: Math.round(used) }),
        why: used >= 100
          ? { en: `The budget is already exceeded${Number.isFinite(over) && over > 0 ? `; at this pace the year ends about ${show(over)} over` : ""}.`, ar: `تم تجاوز الميزانية${Number.isFinite(over) && over > 0 ? `؛ وبهذا المعدل تنتهي السنة بتجاوز نحو ${show(over)}` : ""}.` }
          : { en: `At this pace it will be used up before the year ends${Number.isFinite(over) && over > 0 ? ` (about ${show(over)} over)` : ""}.`, ar: `بهذا المعدل ستنفد قبل نهاية السنة${Number.isFinite(over) && over > 0 ? ` (تجاوز نحو ${show(over)})` : ""}.` },
        recommend: monthly > 0 && Number.isFinite(currentMonthly)
          ? { en: `Hold spending here to about ${show(monthly)} a month for the rest of the year (now ${show(currentMonthly)} a month), or raise the budget on purpose.`, ar: `اجعل الإنفاق هنا نحو ${show(monthly)} شهريًا لبقية السنة (الآن ${show(currentMonthly)} شهريًا)، أو ارفع الميزانية عن قصد.` }
          : { en: "Stop non-essential spending here until the budget is reviewed, or raise it on purpose.", ar: "أوقف الإنفاق غير الضروري هنا إلى أن تُراجع الميزانية، أو ارفعها عن قصد." },
        specialist: "finance", action: { en: "Open the budget report.", ar: "افتح تقرير الميزانية." }, target: { screen: "finance.reports", id: "budget_vs_actual" },
        supporting: [fact("Yearly budget", "الميزانية السنوية", show(b.budget_annual), "accounting"), fact("Spent so far", "المصروف حتى الآن", show(b.actual), "accounting"), fact("Remaining", "المتبقي", show(b.remaining), "accounting"), ...(Number.isFinite(projected) ? [fact("Expected by year end at this pace", "المتوقع بنهاية السنة بهذا المعدل", show(projected), "accounting")] : []), ...(Number.isFinite(over) && over > 0 ? [fact("Expected overspend", "التجاوز المتوقع", show(over), "accounting")] : []), ...(monthly > 0 ? [fact("Monthly allowance left", "المسموح شهريًا المتبقي", show(monthly), "accounting")] : [])],
        prepared: [
          ...(category && Number.isFinite(raiseTo) && Number.isFinite(annual) && raiseTo > annual ? [{
            id: "raise_budget", capability: "finance.budgets.set", requires_approval: true, target: { screen: "finance.reports", id: "budget_vs_actual" },
            label: { en: "Propose a higher budget for approval", ar: "اقترح ميزانية أعلى للموافقة" },
            preview: { en: `Proposes raising the ${ctx.now.getUTCFullYear()} ${category.replace("_", " ")} budget from ${show(annual)} to ${show(raiseTo)}, which covers the spending expected by year end. Nothing changes until you approve.`, ar: `يقترح رفع ميزانية ${category.replace("_", " ")} لسنة ${ctx.now.getUTCFullYear()} من ${show(annual)} إلى ${show(raiseTo)} وهو ما يغطي الإنفاق المتوقع بنهاية السنة. لا يتغير شيء قبل موافقتك.` },
            input: { category, year: ctx.now.getUTCFullYear(), amount: raiseTo },
          }] : []),
          tdy("review_budget", { en: "Add a task to review this budget", ar: "أضف مهمة لمراجعة هذه الميزانية" }, `${name}: ${Math.round(used)}% of the yearly budget (${show(b.actual)} of ${show(b.budget_annual)}) is spent${monthly > 0 ? `; hold to about ${show(monthly)} a month` : ""}.`),
        ].slice(0, 2),
      }
      breaches.push({ subject_key: `ledger:budget:${name}:${ctx.now.getUTCFullYear()}`, subject_type: "budget", subject_id: name, severity: used >= 100 ? "warning" : "info", data: { label: name, advice } })
    }
    return { breaches: breaches.slice(0, 12), decision }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "Your books need attention", ar: "دفاترك تحتاج انتباهًا" }, many: (n) => ({ en: `${n} points in your books need attention`, ar: `${n} نقاط في دفاترك تحتاج انتباهًا` }) }, eps)
  },
  recommend(_ctx, ep) {
    const a = ep.data?.advice as Advice | undefined
    return a ? adviceRecommendation("operations", a, [{ source: "finance.erp_report", summary: String(a.what.en).slice(0, 400) }]) : null
  },
})
