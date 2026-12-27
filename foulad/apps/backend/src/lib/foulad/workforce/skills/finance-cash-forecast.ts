import { defineSkill } from "../engine"
import { fact } from "../advice"
import { acct, money, monthOf, proj, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import { loadForecast } from "../finance-loaders"

/**
 * Zain: the 30, 60 and 90-day cash forecast. It starts from the real cash and bank balance (actual, from the ledger) and adds the
 * invoices, instalments, supplier bills, open purchase orders and recurring expenses already known, each on its own date.
 * Every figure after today is a projection and is labelled one; the assumptions are listed with the forecast and shipped in
 * data.forecast, and what could not be read is named under data.missing. An expected case and a "customers pay 30 days later" case are
 * shown. Sales and costs not yet recorded are NOT included. The forecast is stored as an episode (and shown in the app) only when
 * cash is projected to go negative within 90 days.
 */
export default defineSkill({
  key: "finance.cash_forecast",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Cash forecast: 30, 60 and 90 days", ar: "توقع النقد: 30 و60 و90 يومًا" },
  description: {
    en: "Projects your cash for the next 30, 60 and 90 days from what you are owed, what you owe and your regular expenses, and warns you when it would run out. It shows its assumptions and keeps real balances apart from projections.",
    ar: "يتوقع نقدك خلال 30 و60 و90 يومًا من المستحق لك وعليك ومصروفاتك المنتظمة، وينبّهك عندما قد ينفد. يعرض افتراضاته ويفصل الأرصدة الفعلية عن التوقعات.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.cash_forecast@1"],
  params: {
    stale_overdue_days: { type: "integer", min: 14, max: 180, default: 60, label: { en: "Overdue older than (days) is not counted as collected", ar: "المتأخر الأقدم من (أيام) لا يُحتسب محصّلًا" }, help: { en: "Very old overdue invoices are left out of the expected collections.", ar: "تُستبعد الفواتير المتأخرة القديمة جدًا من التحصيل المتوقع." } },
  },
  capabilities: ["finance.erp_report", "finance.expenses.list", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const { forecast: f, loaded } = await loadForecast(ctx)
    const excluded = loaded.excluded_currencies?.length ? { excluded_currencies: loaded.excluded_currencies } : {}
    if (!f) return { breaches: [], decision: { ledger_available: false, missing: loaded.missing, ...excluded } }
    const cur = loaded.currency
    const expected = f.scenarios.find((s) => s.name === "expected")!, delayed = f.scenarios.find((s) => s.name === "delayed_30")!
    const decision = { ledger_available: true, opening_cash: f.actual.opening_cash, expected_lowest: expected.lowest_cash, delayed_lowest: delayed.lowest_cash, first_negative_on: expected.first_negative_on, missing: loaded.missing, ...excluded }
    if (!expected.first_negative_on && !delayed.first_negative_on) return { breaches: [], decision }
    const sc = expected.first_negative_on ? expected : delayed
    const h = (s: typeof expected, d: number) => s.horizons.find((x) => x.days === d)!
    const advice = zadvice({
      what: expected.first_negative_on
        ? { en: `Projected: your cash goes below zero on ${expected.first_negative_on}, lowest ${money(expected.lowest_cash, cur)} on ${expected.lowest_on}.`, ar: `توقع: ينزل نقدك تحت الصفر في ${expected.first_negative_on}، وأدنى مستوى ${money(expected.lowest_cash, cur)} في ${expected.lowest_on}.` }
        : { en: `Projected: if customers pay 30 days later than planned, cash goes below zero on ${delayed.first_negative_on}.`, ar: `توقع: إذا تأخر العملاء 30 يومًا عن المخطط ينزل النقد تحت الصفر في ${delayed.first_negative_on}.` },
      why: { en: "This is a projection from invoices, bills and regular expenses already in your books, not a prediction of sales. Real balances can differ.", ar: "هذا توقع مبني على الفواتير والمستحقات والمصروفات المنتظمة الموجودة في دفاترك، لا تنبؤ بالمبيعات. قد تختلف الأرصدة الفعلية." },
      recommend: { en: "Collect the largest overdue balances, ask suppliers for later dates on bills that can wait, and postpone purchases that are not urgent.", ar: "حصّل أكبر الأرصدة المتأخرة، واطلب من الموردين مواعيد أبعد للفواتير التي تحتمل التأجيل، وأجّل المشتريات غير العاجلة." },
      action: { en: "Open the cash forecast.", ar: "افتح توقع النقد." }, target: { screen: "finance.reports" },
      supporting: [acct("Cash and bank today", "النقد والبنك اليوم", money(f.actual.opening_cash, cur)), proj("Cash in 30 days", "النقد بعد 30 يومًا", money(h(sc, 30).closing_cash, cur)), proj("Cash in 60 days", "النقد بعد 60 يومًا", money(h(sc, 60).closing_cash, cur)), proj("Cash in 90 days", "النقد بعد 90 يومًا", money(h(sc, 90).closing_cash, cur)), fact("Scenario", "السيناريو", sc.name === "expected" ? "Expected" : "Customers pay 30 days later")],
      prepared: [ztask(ctx, { id: "plan_cash", label: { en: "Add a task to plan cash for the coming weeks", ar: "أضف مهمة لتخطيط النقد للأسابيع القادمة" }, title: "Plan cash for the next 90 days", detail: `Projected to go below zero on ${sc.first_negative_on}. Collect overdue balances and review bills.`, priority: "high", dueInDays: 2 })],
    })
    const sev = sc.first_negative_on && Date.parse(sc.first_negative_on) - Date.parse(ctx.now.toISOString().slice(0, 10)) <= 30 * 864e5 && sc.name === "expected" ? "critical" : "warning"
    return { breaches: [zbreach(`cash_forecast:${monthOf(ctx.now)}`, "cash", monthOf(ctx.now), sev, "Cash forecast", advice, { forecast: f, missing: loaded.missing, ...excluded })], decision }
  },
  notice: znotice({ en: "Your cash may run out", ar: "قد ينفد نقدك" }, (n) => ({ en: `${n} cash forecast warnings`, ar: `${n} تنبيهات توقع النقد` })),
})
