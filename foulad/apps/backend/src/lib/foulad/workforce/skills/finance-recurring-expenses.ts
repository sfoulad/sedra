import { defineSkill } from "../engine"
import { fact } from "../advice"
import { acct, money, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import { loadExpenseRowsDetailed } from "../finance-loaders"
import { detectRecurring } from "../finance-recurring"
import type { Breach } from "../types"

/**
 * Zain: recurring expenses found in the recorded expenses (the same payee or category, at a steady interval, three times or more):
 * a regular expense that did not arrive when expected, or one that became more expensive. These recurring amounts also feed the
 * cash forecast. Only recorded expenses are used; nothing is guessed.
 */
export default defineSkill({
  key: "finance.recurring_expenses",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Recurring expenses", ar: "المصروفات المتكررة" },
  description: {
    en: "Finds your regular expenses (rent, subscriptions, utilities) from what you recorded, and tells you when one is missing this period or has become more expensive.",
    ar: "يجد مصروفاتك المنتظمة (الإيجار والاشتراكات والخدمات) مما سجّلته، ويبلّغك عندما يغيب أحدها هذه الفترة أو يرتفع سعره.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.recurring_expenses@1"],
  params: {
    increase_pct: { type: "integer", min: 3, max: 100, default: 10, label: { en: "Increase to flag (%)", ar: "الزيادة للتنبيه (%)" }, help: { en: "A regular expense that rose by this much since the previous one is flagged.", ar: "يُنبَّه المصروف المنتظم الذي ارتفع بهذه النسبة عن السابق." } },
    missed_after_days: { type: "integer", min: 3, max: 30, default: 7, label: { en: "Missing after (days late)", ar: "يُعتبر غائبًا بعد (أيام تأخر)" }, help: { en: "A regular expense this many days past its expected date is flagged.", ar: "يُنبَّه المصروف المنتظم المتأخر عن موعده المتوقع بهذا العدد من الأيام." } },
  },
  capabilities: ["finance.expenses.list", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const load = await loadExpenseRowsDetailed(ctx, 190)
    const rows = load?.rows
    const excluded = load?.excluded_currencies.length ? { excluded_currencies: load.excluded_currencies } : {}
    if (!rows) return { breaches: [], decision: { expenses_available: false } }
    const cur = String(ctx.tenant.currency ?? "").toUpperCase()
    const found = detectRecurring(rows, today)
    const breaches: Breach[] = []
    for (const r of found) {
      const missed = r.missed && r.days_overdue >= Number(ctx.params.missed_after_days)
      const up = r.increased && (r.increase_pct ?? 0) >= Number(ctx.params.increase_pct)
      if (!missed && !up) continue
      const advice = zadvice({
        what: missed ? { en: `${r.label}: a ${r.cadence} expense of about ${money(r.amount, cur)} was expected on ${r.next_expected} and has not been recorded.`, ar: `${r.label}: كان متوقعًا مصروف ${r.cadence === "weekly" ? "أسبوعي" : r.cadence === "monthly" ? "شهري" : "ربع سنوي"} بنحو ${money(r.amount, cur)} في ${r.next_expected} ولم يُسجَّل.` } : { en: `${r.label}: your ${r.cadence} expense rose ${r.increase_pct}% to ${money(r.last_amount, cur)} (usually ${money(r.amount, cur)}).`, ar: `${r.label}: ارتفع مصروفك ${r.cadence === "weekly" ? "الأسبوعي" : r.cadence === "monthly" ? "الشهري" : "الربع سنوي"} ${r.increase_pct}% إلى ${money(r.last_amount, cur)} (المعتاد ${money(r.amount, cur)}).` },
        why: missed ? { en: "Either the bill is still to be recorded, or it was paid and not entered, or it has stopped: your costs and VAT are understated until it is.", ar: "إما أن الفاتورة لم تُسجَّل بعد أو دُفعت دون تسجيل أو توقفت: التكاليف والضريبة ناقصة حتى تُسجَّل." } : { en: "A rise in a regular cost lowers profit every period; it is worth checking the supplier's notice.", ar: "ارتفاع تكلفة منتظمة يخفض الربح في كل فترة؛ يستحق مراجعة إشعار المورد." },
        recommend: missed ? { en: "Record the expense if it was paid, or confirm that it has ended.", ar: "سجّل المصروف إن دُفع أو تأكد من أنه انتهى." } : { en: "Check the new price with the supplier and update your budget.", ar: "تحقق من السعر الجديد مع المورد وحدّث ميزانيتك." },
        action: { en: "Review the expenses.", ar: "راجع المصروفات." }, target: { screen: "finance.reports" },
        supporting: [acct("Usual amount", "المبلغ المعتاد", money(r.amount, cur)), acct("Last recorded", "آخر تسجيل", `${money(r.last_amount, cur)} on ${r.last_date}`), fact("Times seen", "مرات الظهور", String(r.occurrences))],
        prepared: [ztask(ctx, { id: "check_recurring_expense", label: { en: "Add a task to check this expense", ar: "أضف مهمة لفحص هذا المصروف" }, title: `Check recurring expense: ${r.label}`, detail: missed ? `Expected ${r.next_expected}, not recorded.` : `Rose ${r.increase_pct}%.`, dueInDays: 3, target: { screen: "finance.reports" } })],
      })
      breaches.push(zbreach(`recurring:${r.key}:${r.last_date}`, "recurring_expense", r.key, "info", r.label, advice))
    }
    return { breaches: breaches.slice(0, 8), decision: { ...excluded, expenses_available: true, recurring_found: found.length, flagged: breaches.length, monthly_total: Math.round(found.filter((r) => r.cadence === "monthly").reduce((s, r) => s + num(r.amount), 0) * 1000) / 1000 } }
  },
  notice: znotice({ en: "A regular expense needs a look", ar: "مصروف منتظم يحتاج نظرة" }, (n) => ({ en: `${n} regular expenses need a look`, ar: `${n} مصروفات منتظمة تحتاج نظرة` }), "info"),
})
