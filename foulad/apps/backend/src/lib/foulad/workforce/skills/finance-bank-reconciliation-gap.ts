import { defineSkill } from "../engine"
import { acct, approvalAction, daysBetween, erpReport, money, monthOf, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"

/**
 * Zain: bank items recorded in the books that have not been cleared against a bank statement for a while. Prepares a clearing for
 * approval (the person types the statement date and must confirm every listed item is on the statement) and a task to do the
 * reconciliation. Never clears anything itself; finance.bank.clear is not declared. Silent without a ledger or bank accounts.
 */
export default defineSkill({
  key: "finance.bank_reconciliation_gap",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Bank reconciliation gap", ar: "فجوة المطابقة البنكية" },
  description: {
    en: "Tells you when payments in your books have not been matched to a bank statement for a while, and prepares the clearing for your approval once you have the statement.",
    ar: "يبلّغك عندما تبقى مدفوعات في دفاترك دون مطابقة مع كشف الحساب البنكي لفترة، ويجهّز الإقفال لموافقتك عندما يكون لديك الكشف.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.bank_reconciliation_gap@1"],
  params: {
    stale_days: { type: "integer", min: 3, max: 90, default: 14, label: { en: "Not cleared after (days)", ar: "غير مطابق بعد (أيام)" }, help: { en: "Items older than this that the bank has not cleared are flagged.", ar: "تُنبَّه البنود الأقدم من هذه المدة التي لم يطابقها البنك." } },
  },
  capabilities: ["finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const rep = await erpReport(ctx, "bank_reconciliation", { period: "today" })
    if (!rep) return { breaches: [], decision: { ledger_available: false } }
    const stale = (rep.data.uncleared ?? []).filter((u: any) => u.date && u.event_id && daysBetween(String(u.date), today) >= Number(ctx.params.stale_days)).sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)))
    const decision = { ledger_available: true, uncleared_total: (rep.data.uncleared ?? []).length, stale: stale.length }
    if (!stale.length) return { breaches: [], decision }
    const cur = rep.currency, net = stale.reduce((s: number, u: any) => s + num(u.amount), 0)
    const items = stale.slice(0, 10)
    const advice = zadvice({
      what: { en: `${stale.length} payments in your books (net ${money(net, cur)}) have not been cleared by the bank for ${ctx.params.stale_days} days or more.`, ar: `${stale.length} دفعات في دفاترك (صافي ${money(net, cur)}) لم يطابقها البنك منذ ${ctx.params.stale_days} يومًا أو أكثر.` },
      why: { en: "Unmatched items hide missing deposits, duplicate entries and bank charges, and make the cash balance less reliable.", ar: "البنود غير المطابقة قد تخفي إيداعات مفقودة أو قيودًا مكررة أو رسومًا بنكية وتضعف موثوقية رصيد النقد." },
      recommend: { en: "Compare your latest bank statement with the oldest items, then clear the ones the bank has cleared.", ar: "قارن أحدث كشف حساب بالبنود الأقدم ثم طابق ما طابقه البنك." },
      action: { en: "Open the bank reconciliation.", ar: "افتح المطابقة البنكية." }, target: { screen: "finance.reports" },
      supporting: [acct("Not cleared (net)", "غير مطابق (صافي)", money(net, cur)), acct("Items", "البنود", String(stale.length)), acct("Oldest", "الأقدم", String(items[0].date).slice(0, 10)), acct("Book balance", "الرصيد الدفتري", money(rep.data.book_balance, cur))],
      prepared: [
        ztask(ctx, { id: "reconcile_bank", label: { en: "Add a task to reconcile with the statement", ar: "أضف مهمة للمطابقة مع الكشف" }, title: "Reconcile the bank statement", detail: `${stale.length} items not cleared for ${ctx.params.stale_days}+ days (net ${money(net, cur)}).`, priority: "normal", dueInDays: 3, target: { screen: "finance.reports" } }),
        approvalAction({ id: "clear_bank_items", label: { en: "Prepare clearing the oldest items", ar: "جهّز مطابقة أقدم البنود" }, preview: { en: `Marks the ${items.length} oldest items as cleared by the bank on the statement date you type. Approve only if every one of them appears on your bank statement; the list cannot be changed here.`, ar: `يضع علامة مطابقة على أقدم ${items.length} بنود بتاريخ الكشف الذي تكتبه. وافق فقط إذا ظهر كل بند منها في كشف حسابك البنكي؛ لا يمكن تعديل القائمة هنا.` }, capability: "finance.bank.clear", input: { date: "", items: items.map((u: any) => String(u.event_id)) }, target: { screen: "finance.reports" } }),
      ],
    })
    return { breaches: [zbreach(`bank_uncleared:${monthOf(ctx.now)}`, "bank", monthOf(ctx.now), "warning", "Bank", advice)], decision }
  },
  notice: znotice({ en: "Bank items are waiting to be matched", ar: "بنود بنكية تنتظر المطابقة" }, (n) => ({ en: `${n} bank reconciliation reminders`, ar: `${n} تذكيرات مطابقة بنكية` })),
})
