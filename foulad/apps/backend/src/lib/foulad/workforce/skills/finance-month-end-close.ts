import { defineSkill } from "../engine"
import { fact } from "../advice"
import { addDays, erpReport, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import type { L10n } from "../types"

/**
 * Zain: the month-end checklist for the month that just ended, in the first days of the new month: books up to date, bank items
 * matched, ledger balanced. It reports what is OK, what needs attention and what Zain cannot see yet. Closing the ledger period for
 * the month is not something Sedra does for you (only a filed VAT period can be closed, as its own approved step), and closing a period
 * never files a VAT return. The checklist is information plus one task; it prepares no ledger change.
 */
type Item = { key: string; state: "ok" | "attention" | "unknown"; label: L10n }
export default defineSkill({
  key: "finance.month_end_close",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Month-end checklist", ar: "قائمة إقفال الشهر" },
  description: {
    en: "In the first days of each month, checks that last month's books are up to date, bank items are matched and the books balance, and lists what needs attention before you review the month. It does not close or file anything.",
    ar: "في الأيام الأولى من كل شهر يتحقق من أن دفاتر الشهر الماضي محدّثة وأن البنود البنكية مطابقة وأن الدفاتر متوازنة، ويعرض ما يحتاج انتباهًا قبل مراجعة الشهر. لا يغلق ولا يقدّم أي شيء.",
  },
  triggers_text: { en: "Daily, in the first week of the month.", ar: "يوميًا في الأسبوع الأول من الشهر." },
  covers: ["finance.month_end_close@1"],
  params: {
    until_day: { type: "integer", min: 3, max: 20, default: 10, label: { en: "Check until day of month", ar: "الفحص حتى يوم من الشهر" }, help: { en: "The checklist is prepared in the days up to this day of the new month.", ar: "تُجهَّز القائمة في الأيام حتى هذا اليوم من الشهر الجديد." } },
  },
  capabilities: ["finance.erp_report", "accounting.sync_status", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    if (Number(today.slice(8, 10)) > Number(ctx.params.until_day)) return { breaches: [], decision: { outside_window: true } }
    const end = addDays(`${today.slice(0, 8)}01`, -1), month = end.slice(0, 7)
    const bs = await erpReport(ctx, "balance_sheet", { period: "today" })
    if (!bs) return { breaches: [], decision: { ledger_available: false } }
    const tb = await erpReport(ctx, "trial_balance", { period: "today" })
    const bank = await erpReport(ctx, "bank_reconciliation", { period: "today" })
    const sync: any = await ctx.tryCall("accounting.sync_status", {})
    const items: Item[] = []
    const o = sync.ok ? sync.data?.outbox : null
    const open = o ? num(o.pending) + num(o.dead_letter) + num(o.reconciliation_required) + num(o.held_closed_period) : NaN
    items.push(!o ? { key: "sync", state: "unknown", label: { en: "Whether every sale reached the books", ar: "هل وصلت كل المبيعات إلى الدفاتر" } } : open > 0 ? { key: "sync", state: "attention", label: { en: `${open} sales or purchases have not reached the books yet`, ar: `${open} مبيعات أو مشتريات لم تصل إلى الدفاتر بعد` } } : { key: "sync", state: "ok", label: { en: "Every sale and purchase has reached the books", ar: "كل المبيعات والمشتريات وصلت إلى الدفاتر" } })
    items.push(bs.data.balanced === false ? { key: "balanced", state: "attention", label: { en: "The balance sheet does not balance", ar: "الميزانية غير متوازنة" } } : bs.data.balanced === true ? { key: "balanced", state: "ok", label: { en: "The balance sheet balances", ar: "الميزانية متوازنة" } } : { key: "balanced", state: "unknown", label: { en: "Whether the balance sheet balances", ar: "هل الميزانية متوازنة" } })
    const td = num(tb?.data.total_debit), tc = num(tb?.data.total_credit)
    items.push(!tb || !Number.isFinite(td) || !Number.isFinite(tc) ? { key: "trial_balance", state: "unknown", label: { en: "Whether the trial balance agrees", ar: "هل ميزان المراجعة متطابق" } } : Math.abs(td - tc) > 0.001 ? { key: "trial_balance", state: "attention", label: { en: "Total debits and credits differ", ar: "إجمالي المدين والدائن مختلفان" } } : { key: "trial_balance", state: "ok", label: { en: "Total debits equal total credits", ar: "إجمالي المدين يساوي الدائن" } })
    const unc = bank ? (bank.data.uncleared ?? []).filter((u: any) => u.date && String(u.date).slice(0, 10) <= end).length : null
    items.push(unc === null ? { key: "bank", state: "unknown", label: { en: "Whether bank items are matched", ar: "هل البنود البنكية مطابقة" } } : unc > 0 ? { key: "bank", state: "attention", label: { en: `${unc} bank items from last month are not matched to a statement`, ar: `${unc} بنود بنكية من الشهر الماضي غير مطابقة لكشف الحساب` } } : { key: "bank", state: "ok", label: { en: "Bank items are matched", ar: "البنود البنكية مطابقة" } })
    const att = items.filter((i) => i.state === "attention")
    const advice = zadvice({
      what: att.length ? { en: `Month-end ${month}: ${att.length} of ${items.length} checks need attention.`, ar: `إقفال ${month}: ${att.length} من ${items.length} فحوصات تحتاج انتباهًا.` } : { en: `Month-end ${month}: your books pass the checks Sedra can run.`, ar: `إقفال ${month}: دفاترك تجتاز الفحوصات التي تستطيع سيدرا إجراءها.` },
      why: { en: "Fixing differences while the month is fresh is much easier than at year end. These checks are not an audit.", ar: "تصحيح الفروقات والشهر حديث أسهل بكثير من آخر السنة. هذه الفحوصات ليست تدقيقًا." },
      recommend: { en: "Clear the items that need attention, then review the month's profit and loss with your accountant. Closing a VAT period is a separate step after you have filed the return.", ar: "عالج البنود التي تحتاج انتباهًا ثم راجع أرباح وخسائر الشهر مع محاسبك. إغلاق فترة الضريبة خطوة منفصلة بعد تقديم الإقرار." },
      action: { en: "Open the reports.", ar: "افتح التقارير." }, target: { screen: "finance.reports" },
      supporting: items.map((i) => fact(i.label.en, i.label.ar, i.state === "ok" ? "OK" : i.state === "attention" ? "Needs attention" : "Not available", "accounting")),
      prepared: att.length ? [ztask(ctx, { id: "month_end_review", label: { en: "Add a task for the month-end review", ar: "أضف مهمة لمراجعة نهاية الشهر" }, title: `Month-end review ${month}`, detail: att.map((i) => i.label.en).join("; "), priority: "normal", dueInDays: 5 })] : [],
    })
    return { breaches: [zbreach(`month_end:${month}`, "month", month, att.length ? "warning" : "info", month, advice, { checklist: items })], decision: { month, attention: att.length, unknown: items.filter((i) => i.state === "unknown").length } }
  },
  notice: znotice({ en: "Your month-end checklist is ready", ar: "قائمة إقفال الشهر جاهزة" }, (n) => ({ en: `${n} month-end checklists`, ar: `${n} قوائم إقفال` }), "info"),
})
