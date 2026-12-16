import { defineSkill } from "../engine"
import { fact } from "../advice"
import { acct, addDays, erpReport, money, monthOf, num, proj, r3, zadvice, zbreach, znotice, ztask } from "../finance-kit"

/**
 * Zain: cash runway from the last 90 days of the ledger's cash flow: today's cash and bank balance (an accounting figure) and how
 * many months it lasts if the cash movement of the last 90 days simply continues (a projection, labelled and explained). It is not
 * the scheduled 30/60/90-day forecast; that is finance.cash_forecast. Silent without a ledger or while cash is growing.
 */
export default defineSkill({
  key: "finance.cash_runway",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Cash runway", ar: "مدة كفاية النقد" },
  description: {
    en: "Tells you when your cash would last less than a few months if the last three months of cash movement continue, using your accounting books. It shows the assumption it used. Silent while your cash is growing.",
    ar: "يبلّغك عندما يكفي نقدك أقل من بضعة أشهر إذا استمرت حركة النقد في الأشهر الثلاثة الأخيرة، من دفاترك المحاسبية، ويعرض الافتراض المستخدم. صامت ما دام نقدك في نمو.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.cash_runway@1"],
  params: {
    warn_months: { type: "integer", min: 1, max: 24, default: 3, label: { en: "Warn below (months)", ar: "تنبيه أقل من (أشهر)" }, help: { en: "Flag when cash would last fewer months than this.", ar: "تنبيه عندما يكفي النقد لأقل من هذا العدد من الأشهر." } },
  },
  capabilities: ["finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const from = addDays(today, -89)
    const rep = await erpReport(ctx, "cash_flow", { from, to: today })
    if (!rep) return { breaches: [], decision: { ledger_available: false } }
    const cash = num(rep.data.closing_cash), change = num(rep.data.net_change)
    if (!Number.isFinite(cash) || !Number.isFinite(change)) return { breaches: [], decision: { ledger_available: true, incomplete: true } }
    const burn = r3(-change / 3)
    const cur = rep.currency
    const months = burn > 0 && cash > 0 ? r3(cash / burn) : null
    const decision = { ledger_available: true, cash, net_change_90d: change, monthly_burn: burn > 0 ? burn : 0, runway_months: months }
    const low = cash < 0 || (burn > 0 && months !== null && months < Number(ctx.params.warn_months))
    if (!low) return { breaches: [], decision }
    const advice = zadvice({
      what: cash < 0 ? { en: `Your cash and bank balance is negative: ${money(cash, cur)}.`, ar: `رصيد النقد والبنك سالب: ${money(cash, cur)}.` } : { en: `At the pace of the last 90 days your cash of ${money(cash, cur)} would last about ${months} months.`, ar: `بوتيرة الأيام التسعين الأخيرة يكفي نقدك ${money(cash, cur)} نحو ${months} أشهر.` },
      why: { en: "Cash left after all money in and out, not profit, decides whether you can pay suppliers, rent and staff on time.", ar: "النقد المتبقي بعد كل الوارد والصادر، لا الربح، هو ما يحدد قدرتك على الدفع للموردين والإيجار والرواتب في وقتها." },
      recommend: { en: "Collect overdue customer balances first, delay non-urgent purchases and check the cash forecast for the weeks ahead.", ar: "حصّل أرصدة العملاء المتأخرة أولًا، وأجّل المشتريات غير العاجلة، وراجع توقع النقد للأسابيع القادمة." },
      action: { en: "Open the cash flow report.", ar: "افتح تقرير التدفق النقدي." }, target: { screen: "finance.reports" },
      supporting: [acct("Cash and bank today", "النقد والبنك اليوم", money(cash, cur)), acct("Net cash change, last 90 days", "صافي حركة النقد آخر 90 يومًا", money(change, cur)), ...(months !== null ? [proj("Runway at that pace (months)", "المدة بهذه الوتيرة (أشهر)", String(months))] : []), fact("Assumption", "الافتراض", "The last 90 days repeat; no sales or bills not yet recorded are included")],
      prepared: [ztask(ctx, { id: "review_cash", label: { en: "Add a task to review cash", ar: "أضف مهمة لمراجعة النقد" }, title: "Review cash and collections", detail: `Cash ${money(cash, cur)}; net change over 90 days ${money(change, cur)}.`, priority: cash < 0 ? "urgent" : "high", dueInDays: 2 })],
    })
    return { breaches: [zbreach(`cash_runway:${monthOf(ctx.now)}`, "cash", monthOf(ctx.now), cash < 0 || (months ?? 99) < 1 ? "critical" : "warning", "Cash", advice)], decision }
  },
  notice: znotice({ en: "Your cash may not last", ar: "قد لا يكفي نقدك" }, (n) => ({ en: `${n} cash warnings`, ar: `${n} تنبيهات نقد` })),
})
