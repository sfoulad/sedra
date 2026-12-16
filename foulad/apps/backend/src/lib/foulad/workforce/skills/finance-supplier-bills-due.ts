import { defineSkill } from "../engine"
import { fact } from "../advice"
import { acct, addDays, approvalAction, daysBetween, erpReport, money, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import type { Breach } from "../types"

/**
 * Zain: supplier bills that are overdue or fall due soon, from the ledger's payables report. Where the bill is one Sedra recorded
 * (its accounting document matches a purchase event) the payment is prepared as an approval for the person to confirm; otherwise a
 * task. Nothing is paid by Zain: finance.purchases.pay is never declared by the skill. Silent without a ledger.
 */
export default defineSkill({
  key: "finance.supplier_bills_due",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Supplier bills due", ar: "فواتير الموردين المستحقة" },
  description: {
    en: "Tells you about supplier bills that are overdue or due soon, from your accounting books, and prepares the payment for your approval. Nothing is paid until you approve it.",
    ar: "يبلّغك بفواتير الموردين المتأخرة أو القريبة الاستحقاق من دفاترك المحاسبية، ويجهّز الدفع لموافقتك. لا يُدفع شيء قبل موافقتك.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["finance.supplier_bills_due@1"],
  params: {
    due_within_days: { type: "integer", min: 1, max: 30, default: 7, label: { en: "Due within (days)", ar: "تستحق خلال (أيام)" }, help: { en: "Bills falling due inside this window are flagged, with all overdue bills.", ar: "تُنبَّه الفواتير القادمة خلال هذه المدة مع كل الفواتير المتأخرة." } },
  },
  capabilities: ["finance.erp_report", "finance.purchases.status", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 360 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const rep = await erpReport(ctx, "payables", { period: "today" })
    if (!rep) return { breaches: [], decision: { ledger_available: false } }
    const horizon = addDays(today, Number(ctx.params.due_within_days))
    const bills = (rep.data.invoices ?? []).filter((b: any) => num(b.outstanding) > 0 && b.due_date && String(b.due_date).slice(0, 10) <= horizon).sort((a: any, b: any) => String(a.due_date).localeCompare(String(b.due_date))).slice(0, 8)
    const events = new Map<string, any>()
    if (bills.length) {
      const st: any = await ctx.tryCall("finance.purchases.status", { type: "purchase.invoiced", state: "applied", limit: 100 })
      if (st.ok) for (const e of st.data?.events ?? []) if (e.erp_document) events.set(String(e.erp_document), e)
    }
    const breaches: Breach[] = []
    const cur = rep.currency
    for (const b of bills) {
      const due = String(b.due_date).slice(0, 10), late = daysBetween(due, today)
      const ev = events.get(String(b.invoice))
      const out = num(b.outstanding)
      const advice = zadvice({
        what: late > 0 ? { en: `${b.supplier}: bill ${b.invoice} of ${money(out, cur)} is ${late} days overdue.`, ar: `${b.supplier}: الفاتورة ${b.invoice} بقيمة ${money(out, cur)} متأخرة ${late} يومًا.` } : { en: `${b.supplier}: bill ${b.invoice} of ${money(out, cur)} is due on ${due}.`, ar: `${b.supplier}: الفاتورة ${b.invoice} بقيمة ${money(out, cur)} تستحق في ${due}.` },
        why: late > 0 ? { en: "Late payment can cost supplier goodwill, late fees or supply.", ar: "التأخر في الدفع قد يكلّف ثقة المورد أو رسومًا أو انقطاع التوريد." } : { en: "Paying on the due date keeps the supplier relationship and avoids late fees.", ar: "الدفع في موعده يحفظ علاقة المورد ويتجنب الرسوم." },
        recommend: { en: "Check the cash you have, then pay the bill.", ar: "تحقق من السيولة لديك ثم ادفع الفاتورة." },
        action: { en: "Open the bill.", ar: "افتح الفاتورة." }, target: { screen: "finance.reports" },
        supporting: [acct("Supplier", "المورد", String(b.supplier)), acct("Outstanding", "المتبقي", money(out, cur)), fact("Due", "الاستحقاق", due)],
        prepared: [ev
          ? approvalAction({ id: "pay_supplier_bill", label: { en: "Prepare the supplier payment for approval", ar: "جهّز دفعة المورد للموافقة" }, preview: { en: `Records a payment of ${money(out, cur)} to ${b.supplier} against bill ${b.invoice}, paid from the bank, dated ${today}. Nothing is paid until you approve.`, ar: `يسجّل دفعة ${money(out, cur)} إلى ${b.supplier} مقابل الفاتورة ${b.invoice} من البنك بتاريخ ${today}. لا يُدفع شيء قبل موافقتك.` }, capability: "finance.purchases.pay", input: { date: today, purchase_event_id: ev.event_id, amount: out.toFixed(3), paid_from: "bank" }, target: { screen: "finance.reports" } })
          : ztask(ctx, { id: "pay_supplier_bill", label: { en: "Add a task to pay this bill", ar: "أضف مهمة لدفع هذه الفاتورة" }, title: `Pay ${b.supplier}: ${b.invoice}`, detail: `Bill ${b.invoice} of ${money(out, cur)} is due ${due}.`, priority: late > 0 ? "high" : "normal", dueInDays: Math.max(1, -late), target: { screen: "finance.reports" } })],
      })
      breaches.push(zbreach(`supplier_bill:${b.invoice}:${due}`, "supplier_bill", String(b.invoice), late > 14 ? "critical" : late > 0 ? "warning" : "info", String(b.invoice), advice))
    }
    return { breaches, decision: { ledger_available: true, bills_flagged: bills.length } }
  },
  notice: znotice({ en: "A supplier bill needs attention", ar: "فاتورة مورد تحتاج انتباهًا" }, (n) => ({ en: `${n} supplier bills need attention`, ar: `${n} فواتير موردين تحتاج انتباهًا` })),
})
