import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { defineSkill } from "../engine"
import { addDays, erpReport, money, num } from "../finance-kit"
import { join } from "../text"
import type { L10n } from "../types"

/**
 * Zain: the monthly financial management briefing, delivered once a month on the chosen day (business time) to owners and managers:
 * last month's income, expenses and result, cash today, what customers owe and what is overdue, what is owed to suppliers and how
 * many finance items are open. Every figure is an accounting figure read from the ledger; a report that cannot be read is
 * "not available", never zero. Management-level insight stays with Khalid's daily briefing; this is the detailed financial view. No AI.
 */
export default defineSkill({
  key: "finance.monthly_briefing",
  version: "1.0.0",
  specialist: "finance",
  kind: "scheduled",
  title: { en: "Monthly financial briefing", ar: "الملخص المالي الشهري" },
  description: {
    en: "Once a month: last month's income, expenses and result, your cash, what customers owe you and what you owe suppliers, and the finance items still open. From your accounting books; silent without them.",
    ar: "مرة شهريًا: دخل الشهر الماضي ومصروفاته ونتيجته، ونقدك، وما يدين به العملاء لك وما تدين به للموردين، والبنود المالية المفتوحة. من دفاترك المحاسبية؛ صامت بدونها.",
  },
  triggers_text: { en: "Once a month, on the chosen day, at the chosen time.", ar: "مرة شهريًا في اليوم والوقت المختارين." },
  covers: ["finance.monthly_briefing@1"],
  params: {
    time_of_day: { type: "time_of_day", default: "09:00", label: { en: "Delivery time", ar: "وقت الإرسال" }, help: { en: "In the business's time zone.", ar: "بتوقيت النشاط." } },
    day_of_month: { type: "integer", min: 1, max: 28, default: 3, label: { en: "Day of the month", ar: "يوم الشهر" }, help: { en: "The briefing is sent on this day for the month that just ended.", ar: "يُرسل الملخص في هذا اليوم عن الشهر الذي انتهى." } },
  },
  capabilities: ["finance.erp_report"],
  events: [],
  schedule: { daily_at_param: "time_of_day" },
  async run(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    if (Number(today.slice(8, 10)) !== Number(ctx.params.day_of_month)) return { decision: { skipped: "not_the_day" } }
    const end = addDays(`${today.slice(0, 8)}01`, -1), start = `${end.slice(0, 8)}01`, month = end.slice(0, 7)
    const pl = await erpReport(ctx, "profit_and_loss", { from: start, to: end })
    if (!pl) return { decision: { skipped: "ledger_unavailable" } }
    const cf = await erpReport(ctx, "cash_flow", { from: start, to: today })
    const ag = await erpReport(ctx, "receivables_ageing", { period: "today" })
    const pay = await erpReport(ctx, "payables", { period: "today" })
    const cur = pl.currency
    const na: L10n = { en: "not available", ar: "غير متاح" }
    const owed = ag ? (ag.data.customers ?? []).reduce((s: number, c: any) => s + num(c.total), 0) : NaN
    const overdue = ag ? (ag.data.customers ?? []).reduce((s: number, c: any) => s + (num(c.total) - num(c.not_due)), 0) : NaN
    const owe = pay ? (pay.data.invoices ?? []).reduce((s: number, b: any) => s + num(b.outstanding), 0) : NaN
    const payOver = pay ? (pay.data.invoices ?? []).filter((b: any) => b.due_date && String(b.due_date).slice(0, 10) < today).reduce((s: number, b: any) => s + num(b.outstanding), 0) : NaN
    const m = (v: number): L10n => (Number.isFinite(v) ? { en: money(v, cur), ar: money(v, cur) } : na)
    const pg = ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const open = Number(((await pg.raw(`select count(*)::int as n from foulad_workforce_episode where tenant_id = ? and specialist = 'finance' and state = 'open' and deleted_at is null`, [ctx.tenant.id])).rows as any[])[0]?.n ?? 0)
    const net = num(pl.data.net_profit)
    const lines: L10n[] = [
      { en: `${month} (from your accounting books): income ${m(num(pl.data.total_income)).en}, expenses ${m(num(pl.data.total_expenses)).en}, ${net >= 0 ? "profit" : "loss"} ${m(Math.abs(net)).en}.`, ar: `${month} (من دفاترك المحاسبية): الدخل ${m(num(pl.data.total_income)).ar}، المصروفات ${m(num(pl.data.total_expenses)).ar}، ${net >= 0 ? "الربح" : "الخسارة"} ${m(Math.abs(net)).ar}.` },
      { en: `Cash and bank today: ${m(num(cf?.data.closing_cash)).en}.`, ar: `النقد والبنك اليوم: ${m(num(cf?.data.closing_cash)).ar}.` },
      { en: `Customers owe you ${m(owed).en}, of which ${m(overdue).en} is overdue.`, ar: `يدين لك العملاء بـ ${m(owed).ar}، منها ${m(overdue).ar} متأخر.` },
      { en: `You owe suppliers ${m(owe).en}, of which ${m(payOver).en} is overdue.`, ar: `عليك للموردين ${m(owe).ar}، منها ${m(payOver).ar} متأخر.` },
      { en: open ? `${open} finance items are still open for you.` : "No finance items are open.", ar: open ? `${open} بنود مالية ما زالت مفتوحة لك.` : "لا توجد بنود مالية مفتوحة." },
    ]
    await ctx.notify({ severity: "info", title: { en: "Monthly financial briefing", ar: "الملخص المالي الشهري" }, body: join(lines), data: { briefing: { month, currency: cur, income: num(pl.data.total_income), expenses: num(pl.data.total_expenses), net_profit: net, source: "accounting" }, target: { screen: "finance.reports" }, related_specialist: "finance" } }, "managers_and_owners", { kind: "briefing", month })
    return { decision: { month, delivered: !ctx.run.dry_run, open_items: open } }
  },
})
