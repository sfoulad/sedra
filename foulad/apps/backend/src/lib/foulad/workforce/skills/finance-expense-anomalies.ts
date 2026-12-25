import { defineSkill } from "../engine"
import { fact } from "../advice"
import { acct, addDays, approvalAction, money, monthOf, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import { splitExpensesByCurrency } from "../finance-loaders"
import type { Breach } from "../types"

/**
 * Zain: unusual expenses from the recorded expenses: a category this month far above its own recent average, and entries that look
 * recorded twice (same date, amount, category and document number). Only recorded expenses are read; nothing is guessed. Deleting a
 * duplicate is prepared as an approval for a manually entered expense only; the person decides. Spikes get a review task.
 */
export default defineSkill({
  key: "finance.expense_anomalies",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Unusual expenses", ar: "المصروفات غير المعتادة" },
  description: {
    en: "Spots expense categories far above their usual level and entries that look recorded twice, and prepares a review task or, for a duplicate, a deletion for your approval.",
    ar: "يرصد فئات المصروفات المرتفعة كثيرًا عن مستواها المعتاد والقيود التي تبدو مسجّلة مرتين، ويجهّز مهمة مراجعة أو حذفًا للتكرار لموافقتك.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.expense_anomalies@1"],
  params: {
    spike_pct: { type: "integer", min: 20, max: 500, default: 50, label: { en: "Increase to flag (%)", ar: "الزيادة للتنبيه (%)" }, help: { en: "A category this month this far above its average of the last three months is flagged.", ar: "تُنبَّه الفئة هذا الشهر إذا زادت بهذه النسبة عن متوسط الأشهر الثلاثة الماضية." } },
    min_amount: { type: "integer", min: 1, max: 100000, default: 50, label: { en: "Smallest increase to flag", ar: "أصغر زيادة للتنبيه" }, help: { en: "Ignore increases smaller than this amount (business currency).", ar: "تجاهل الزيادات الأصغر من هذا المبلغ (بعملة النشاط)." } },
  },
  capabilities: ["finance.expenses.list", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const monthStart = `${monthOf(ctx.now)}-01`
    const from = addDays(monthStart, -92)
    const r: any = await ctx.tryCall("finance.expenses.list", { from_date: from, to_date: today, limit: 200 })
    if (!r.ok) return { breaches: [], decision: { expenses_available: false } }
    // The label is the business currency only, never taken from an expense row.
    const cur = String(ctx.tenant.currency ?? "").toUpperCase()
    // Business currency only: expenses in another currency are never added to these totals or labelled with this currency.
    // They are reported in the decision (`excluded_currencies`), not dropped silently.
    const { kept, excluded_currencies } = splitExpensesByCurrency<any>(r.data?.expenses ?? [], ctx.tenant.currency)
    const excluded = excluded_currencies.length ? { excluded_currencies } : {}
    const rows: any[] = kept.filter((e: any) => Number.isFinite(num(e.amount)) && e.date)
    const breaches: Breach[] = []
    const thisMonth = new Map<string, number>(), prior = new Map<string, number>(), label = new Map<string, string>()
    for (const e of rows) {
      const k = String(e.category ?? "other"); label.set(k, String(e.category_label ?? k))
      const m = (String(e.date).slice(0, 10) >= monthStart ? thisMonth : prior)
      m.set(k, (m.get(k) ?? 0) + num(e.amount))
    }
    for (const [k, cur0] of thisMonth) {
      const avg = (prior.get(k) ?? 0) / 3
      const inc = cur0 - avg
      if (avg > 0 && inc >= Number(ctx.params.min_amount) && inc / avg >= Number(ctx.params.spike_pct) / 100) {
        const advice = zadvice({
          what: { en: `${label.get(k)} spending this month is ${money(cur0, cur)}, ${Math.round((inc / avg) * 100)}% above its usual ${money(avg, cur)}.`, ar: `إنفاق ${label.get(k)} هذا الشهر ${money(cur0, cur)}، أعلى بنسبة ${Math.round((inc / avg) * 100)}% من المعتاد ${money(avg, cur)}.` },
          why: { en: "A one-off bill, a rate change or a mistaken entry all show up as a jump; it is worth knowing which.", ar: "فاتورة استثنائية أو تغيّر سعر أو قيد خاطئ كلها تظهر كقفزة؛ ومن المفيد معرفة السبب." },
          recommend: { en: "Open the entries in this category and confirm each one is right.", ar: "افتح قيود هذه الفئة وتأكد من صحة كل قيد." },
          action: { en: "Review the expenses.", ar: "راجع المصروفات." }, target: { screen: "finance.reports" },
          supporting: [acct("This month", "هذا الشهر", money(cur0, cur)), acct("Monthly average (3 months)", "المتوسط الشهري (3 أشهر)", money(avg, cur)), fact("Category", "الفئة", String(label.get(k)))],
          prepared: [ztask(ctx, { id: "review_expense_category", label: { en: "Add a task to review this category", ar: "أضف مهمة لمراجعة هذه الفئة" }, title: `Review ${label.get(k)} expenses`, detail: `${money(cur0, cur)} this month against ${money(avg, cur)} usual.`, priority: "normal", dueInDays: 3, target: { screen: "finance.reports" } })],
        })
        breaches.push(zbreach(`expense_spike:${k}:${monthOf(ctx.now)}`, "expense_category", k, "info", String(label.get(k)), advice))
      }
    }
    const seen = new Map<string, any>()
    for (const e of [...rows].sort((a, b) => String(a.date).localeCompare(String(b.date)))) {
      const key = [String(e.date).slice(0, 10), num(e.amount).toFixed(3), e.category, e.document_number || e.supplier || ""].join("|")
      if (!e.document_number && !e.supplier) continue
      const first = seen.get(key)
      if (!first) { seen.set(key, e); continue }
      const manual = (e.source ?? "manual") === "manual"
      const advice = zadvice({
        what: { en: `Two expenses look the same: ${money(num(e.amount), cur)} on ${String(e.date).slice(0, 10)} (${e.category_label ?? e.category}).`, ar: `قيدان متطابقان: ${money(num(e.amount), cur)} بتاريخ ${String(e.date).slice(0, 10)} (${e.category_label ?? e.category}).` },
        why: { en: "A duplicate overstates costs, understates profit and may claim input VAT twice.", ar: "التكرار يضخّم التكاليف ويخفض الربح وقد يطالب بضريبة المدخلات مرتين." },
        recommend: { en: "Check both entries against the receipt and remove the duplicate if it is one.", ar: "قارن القيدين بالإيصال واحذف المكرر إن كان كذلك." },
        action: { en: "Review the expenses.", ar: "راجع المصروفات." }, target: { screen: "finance.reports" },
        supporting: [acct("Amount", "المبلغ", money(num(e.amount), cur)), fact("Date", "التاريخ", String(e.date).slice(0, 10))],
        prepared: [manual ? approvalAction({ id: "delete_duplicate_expense", label: { en: "Prepare deleting the later entry", ar: "جهّز حذف القيد الأحدث" }, preview: { en: "Deletes the later of the two entries. It stays in the history with who deleted it and when. Approve only if it is a true duplicate.", ar: "يحذف القيد الأحدث من القيدين. يبقى في السجل مع من حذفه ومتى. وافق فقط إذا كان تكرارًا فعلًا." }, capability: "finance.expenses.delete", input: { id: String(e.id), reason: "Duplicate of another entry" }, target: { screen: "finance.reports" } }) : ztask(ctx, { id: "review_duplicate_expense", label: { en: "Add a task to check the duplicate", ar: "أضف مهمة لفحص التكرار" }, title: "Check a duplicate expense", detail: `${money(num(e.amount), cur)} on ${String(e.date).slice(0, 10)}.`, priority: "normal", dueInDays: 3, target: { screen: "finance.reports" } })],
      })
      breaches.push(zbreach(`expense_duplicate:${e.id}`, "expense", String(e.id), "warning", String(e.id), advice))
    }
    return { breaches: breaches.slice(0, 10), decision: { expenses_available: true, rows: rows.length, flagged: breaches.length, ...excluded } }
  },
  notice: znotice({ en: "An expense looks unusual", ar: "مصروف يبدو غير معتاد" }, (n) => ({ en: `${n} expenses look unusual`, ar: `${n} مصروفات تبدو غير معتادة` }), "info"),
})
