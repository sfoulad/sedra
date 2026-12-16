import { defineSkill } from "../engine"
import { fact } from "../advice"
import { acct, erpReport, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import type { Breach } from "../types"

/**
 * Zain: integrity of the ledger itself: the balance sheet balances, total debits equal total credits, entries are not held because
 * they fall in a closed period, and no document disagrees between Sedra and the books. The sync of failed records (dead letters,
 * entries waiting to post) is already watched by Khalid (fin:books_out_of_sync, fin:reconciliation_required) and its retry is
 * prepared there; Zain does not repeat it. Zain only reads and adds review tasks; it changes nothing in the books.
 */
export default defineSkill({
  key: "finance.data_integrity",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Books integrity check", ar: "فحص سلامة الدفاتر" },
  description: {
    en: "Checks that your books balance, that nothing is held back by a closed period and that documents agree between Sedra and your ledger, and tells you when something does not add up.",
    ar: "يتحقق من أن دفاترك متوازنة وأن شيئًا لا يُحجز بسبب فترة مغلقة وأن المستندات متطابقة بين سيدرا ودفترك، ويبلّغك عندما لا يتطابق شيء.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.data_integrity@1"],
  params: {},
  capabilities: ["finance.erp_report", "accounting.sync_status", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const bs = await erpReport(ctx, "balance_sheet", { period: "today" })
    const tb = await erpReport(ctx, "trial_balance", { period: "today" })
    const sync: any = await ctx.tryCall("accounting.sync_status", {})
    if (!bs && !tb && !sync.ok) return { breaches: [], decision: { ledger_available: false } }
    const cur = bs?.currency ?? tb?.currency ?? ""
    const issues: { key: string; severity: "info" | "warning" | "critical"; what: { en: string; ar: string }; why: { en: string; ar: string }; recommend: { en: string; ar: string }; facts: any[] }[] = []
    if (bs && bs.data.balanced === false) issues.push({ key: "balance_sheet", severity: "critical", what: { en: "Your balance sheet does not balance: assets differ from liabilities plus equity.", ar: "ميزانيتك غير متوازنة: الأصول تختلف عن الالتزامات مع حقوق الملكية." }, why: { en: "A balanced ledger is the basis of every report and of the VAT return.", ar: "الدفتر المتوازن أساس كل التقارير وإقرار الضريبة." }, recommend: { en: "Ask your accountant to find the entry that causes the difference before relying on reports.", ar: "اطلب من محاسبك إيجاد القيد المسبب للفرق قبل الاعتماد على التقارير." }, facts: [acct("Total assets", "إجمالي الأصول", `${bs.data.total_assets} ${cur}`), acct("Liabilities and equity", "الالتزامات وحقوق الملكية", `${num(bs.data.total_liabilities) + num(bs.data.total_equity)} ${cur}`)] })
    const td = num(tb?.data.total_debit), tc = num(tb?.data.total_credit)
    if (tb && Number.isFinite(td) && Number.isFinite(tc) && Math.abs(td - tc) > 0.001) issues.push({ key: "trial_balance", severity: "critical", what: { en: `Total debits (${td.toFixed(3)}) and credits (${tc.toFixed(3)}) in the trial balance differ.`, ar: `إجمالي المدين (${td.toFixed(3)}) والدائن (${tc.toFixed(3)}) في ميزان المراجعة مختلفان.` }, why: { en: "Debits must equal credits in correct books.", ar: "يجب أن يتساوى المدين والدائن في الدفاتر الصحيحة." }, recommend: { en: "Ask your accountant to review recent entries.", ar: "اطلب من محاسبك مراجعة القيود الأخيرة." }, facts: [acct("Total debit", "إجمالي المدين", td.toFixed(3)), acct("Total credit", "إجمالي الدائن", tc.toFixed(3))] })
    const o = sync.ok ? sync.data?.outbox ?? {} : {}
    const held = num(o.held_closed_period)
    if (held > 0) issues.push({ key: "held_closed_period", severity: "warning", what: { en: `${held} entries are held because they fall in a period already closed in your books.`, ar: `${held} قيود محجوزة لأنها تقع في فترة مغلقة في دفاترك.` }, why: { en: "They are not in your reports or your VAT return until the period issue is resolved.", ar: "لا تظهر في تقاريرك أو إقرار الضريبة حتى تُعالَج مشكلة الفترة." }, recommend: { en: "Decide with your accountant whether to reopen the period or post them in the current one.", ar: "قرّر مع محاسبك إعادة فتح الفترة أو ترحيلها في الفترة الحالية." }, facts: [acct("Held entries", "قيود محجوزة", String(held))] })
    const rc = sync.ok ? sync.data?.reconcile ?? {} : {}
    const miss = num(rc.erp_missing)
    if (miss > 0) issues.push({ key: "erp_missing", severity: "warning", what: { en: `${miss} documents recorded in Sedra were not found in your books.`, ar: `${miss} مستندات مسجّلة في سيدرا لم تُوجد في دفاترك.` }, why: { en: "Reports and VAT may miss these sales or purchases.", ar: "قد تغيب هذه المبيعات أو المشتريات عن التقارير والضريبة." }, recommend: { en: "Review the accounting status to see which documents.", ar: "راجع حالة المحاسبة لمعرفة المستندات." }, facts: [acct("Documents missing in the books", "مستندات غير موجودة في الدفاتر", String(miss))] })
    const breaches: Breach[] = issues.map((i) => zbreach(`integrity:${i.key}`, "ledger", i.key, i.severity, i.key, zadvice({ what: i.what, why: i.why, recommend: i.recommend, action: { en: "Open the accounting status.", ar: "افتح حالة المحاسبة." }, target: { screen: "accounting.status" }, supporting: i.facts, prepared: [ztask(ctx, { id: `review_${i.key}`, label: { en: "Add a task to resolve this", ar: "أضف مهمة لمعالجة هذا" }, title: `Books check: ${i.key.replace(/_/g, " ")}`, detail: i.what.en, priority: i.severity === "critical" ? "urgent" : "high", dueInDays: 2, target: { screen: "accounting.status" } })] })))
    return { breaches, decision: { ledger_available: !!(bs || tb), balanced: bs?.data.balanced ?? null, issues: issues.map((i) => i.key) } }
  },
  notice: znotice({ en: "Your books do not add up", ar: "دفاترك لا تتطابق" }, (n) => ({ en: `${n} books integrity findings`, ar: `${n} ملاحظات سلامة الدفاتر` })),
})
