import { defineSkill } from "../engine"
import { fact } from "../advice"
import { acct, daysBetween, money, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import type { Breach } from "../types"

/**
 * Zain: won work that has not been invoiced. A quotation converted to an order that still has no invoice in the books after a few
 * days is revenue not yet billed. Sara chases quotations the customer has not answered; Zain checks the billing after the win.
 * Prepares a task only. Silent without a ledger.
 */
export default defineSkill({
  key: "finance.quotation_to_invoice",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Won quotations not yet invoiced", ar: "عروض أسعار مقبولة لم تُفوتَر" },
  description: {
    en: "Tells you about quotations that became orders but still have no invoice in your books, so work is not delivered without being billed.",
    ar: "يبلّغك بعروض أسعار تحولت إلى طلبات وما زالت بلا فاتورة في دفاترك، حتى لا يُنجَز عمل دون فوترته.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.quotation_to_invoice@1"],
  params: {
    after_days: { type: "integer", min: 1, max: 60, default: 3, label: { en: "No invoice after (days)", ar: "بلا فاتورة بعد (أيام)" }, help: { en: "A converted quotation older than this with no invoice is flagged.", ar: "يُنبَّه عرض السعر المحوَّل الأقدم من هذه المدة دون فاتورة." } },
  },
  capabilities: ["finance.quotations.list", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const r: any = await ctx.tryCall("finance.quotations.list", { status: "converted", limit: 100 })
    if (!r.ok || r.data?.available === false) return { breaches: [], decision: { available: false } }
    const breaches: Breach[] = []
    for (const q of r.data?.items ?? []) {
      const since = q.date ? daysBetween(String(q.date), today) : null
      if (q.invoice || !q.order_id || since === null || since < Number(ctx.params.after_days)) continue
      const ref = q.document ?? q.id
      const total = num(q.grand_total)
      const cur = String(q.currency ?? ctx.tenant.currency ?? "").toUpperCase()
      const advice = zadvice({
        what: { en: `Quotation ${ref} became an order ${since} days ago but has no invoice.`, ar: `عرض السعر ${ref} تحوّل إلى طلب منذ ${since} يومًا دون فاتورة.` },
        why: { en: "Work that is not invoiced is not collected, and its VAT is not reported.", ar: "العمل غير المُفوتَر لا يُحصَّل ولا تُصرَّح ضريبته." },
        recommend: { en: "Issue the invoice for this order.", ar: "أصدر فاتورة لهذا الطلب." },
        action: { en: "Open the quotation.", ar: "افتح عرض السعر." }, target: { screen: "quotations.detail", id: q.id },
        supporting: [acct("Quotation", "عرض السعر", String(ref)), ...(Number.isFinite(total) ? [acct("Quoted total", "الإجمالي المعروض", money(total, cur))] : []), fact("Converted", "تاريخ العرض", String(q.date).slice(0, 10))],
        prepared: [ztask(ctx, { id: "invoice_converted_quotation", label: { en: "Add a task to invoice this order", ar: "أضف مهمة لفوترة هذا الطلب" }, title: `Invoice order from quotation ${ref}`, detail: `Quotation ${ref} became an order ${since} days ago with no invoice.`, priority: "high", dueInDays: 1, target: { screen: "quotations.detail", id: q.id } })],
      })
      breaches.push(zbreach(`quotation_unbilled:${q.id}`, "quotation", String(q.id), "warning", String(ref), advice))
    }
    return { breaches: breaches.slice(0, 15), decision: { available: true, converted: (r.data?.items ?? []).length, flagged: breaches.length } }
  },
  notice: znotice({ en: "Won work has not been invoiced", ar: "عمل مكتسب لم يُفوتَر" }, (n) => ({ en: `${n} orders without an invoice`, ar: `${n} طلبات بلا فاتورة` })),
})
