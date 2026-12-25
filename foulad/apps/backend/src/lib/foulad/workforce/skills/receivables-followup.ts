import { defineSkill } from "../engine"
import { adviceNotice, fact, type Advice } from "../advice"
import { customerMessage, dayMs, draftOf, followupTask } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): the commercial side of money owed to the business: instalments falling due soon, overdue invoices from
 * the accounting ledger and a customer whose open balance is large. Figures come from ERP (finance.installments.outstanding,
 * finance.erp_report receivables) and are labelled accounting. Without an active ledger the skill says nothing, never zero.
 * Zain owns accounting accuracy and collection controls; Sara prepares the customer conversation only. Never contacts anyone.
 */
export default defineSkill({
  key: "sales.receivables_followup",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Payments owed by customers", ar: "المبالغ المستحقة على العملاء" },
  description: {
    en: "Tells you once about instalments due soon, overdue invoices and customers with a large open balance, using your accounting ledger, and prepares a follow-up task with a message draft. Silent without a ledger.",
    ar: "يبلّغك مرة عن أقساط تستحق قريبًا وفواتير متأخرة وعملاء برصيد مفتوح كبير من دفتر الحسابات، ويجهّز مهمة متابعة مع مسودة رسالة. صامت بدون دفتر.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["sales.receivables_followup@1"],
  params: {
    due_within_days: { type: "integer", min: 1, max: 30, default: 3, label: { en: "Instalments due within (days)", ar: "أقساط تستحق خلال (أيام)" }, help: { en: "Upcoming instalments inside this window are flagged.", ar: "تُنبَّه الأقساط القادمة خلال هذه المدة." } },
    exposure_amount: { type: "integer", min: 1, max: 1000000, default: 500, label: { en: "Large open balance", ar: "رصيد مفتوح كبير" }, help: { en: "A customer owing more than this (in the business currency) is flagged.", ar: "يُنبَّه إلى عميل مدين بأكثر من هذا المبلغ (بعملة النشاط)." } },
  },
  capabilities: ["finance.installments.outstanding", "finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 360 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const breaches: Breach[] = []
    const inst: any = await ctx.tryCall("finance.installments.outstanding", {})
    const rows = inst.ok ? (inst.data?.instalments ?? []) : []
    const horizon = ctx.now.getTime() + Number(ctx.params.due_within_days) * dayMs
    const soon = rows.filter((i: any) => i.due_date && new Date(i.due_date).getTime() >= ctx.now.getTime() - dayMs && new Date(i.due_date).getTime() <= horizon && Number(i.remaining) > 0)
    for (const i of soon.slice(0, 15)) {
      const ref = `${i.invoice}`
      // A payment plan is in its invoice's currency, which need not be the ledger's.
      const amount = `${i.remaining} ${String(i.currency ?? "").toUpperCase()}`.trim()
      const advice: Advice = {
        what: fill({ en: "An instalment on {r} of {a} falls due on {d}.", ar: "قسط على {r} بقيمة {a} يستحق في {d}." }, { r: ref, a: amount, d: String(i.due_date).slice(0, 10) }),
        why: { en: "A friendly reminder before the date keeps payments on time.", ar: "تذكير ودّي قبل الموعد يُبقي الدفعات في وقتها." },
        recommend: { en: "Send the customer a reminder a day or two before.", ar: "أرسل للعميل تذكيرًا قبل يوم أو يومين." },
        specialist: "sales", action: { en: "Open the invoice.", ar: "افتح الفاتورة." }, target: { screen: "finance.invoices" },
        supporting: [fact("Invoice", "الفاتورة", ref, "accounting"), fact("Remaining", "المتبقي", amount, "accounting"), fact("Due", "الاستحقاق", String(i.due_date).slice(0, 10), "accounting")],
        prepared: [(i.order_id || i.order) ? customerMessage({ id: "remind_instalment", label: { en: "Prepare a payment reminder to the customer", ar: "جهّز تذكير دفع للعميل" }, order_id: String(i.order_id ?? i.order), subject: `Reminder: instalment on ${ref}`, category: "payment", draft: draftOf("payment_reminder", { ref: `the instalment on ${ref}`, when: { en: ` on ${String(i.due_date).slice(0, 10)}`, ar: ` في ${String(i.due_date).slice(0, 10)}` } }), target: { screen: "finance.invoices" } }) : followupTask({ id: "remind_instalment", now: ctx.now, label: { en: "A reminder task with a message draft", ar: "مهمة تذكير مع مسودة رسالة" }, title: `Remind about instalment on ${ref}`, detail: `Instalment of ${amount} on ${ref} is due ${String(i.due_date).slice(0, 10)}.`, draft: draftOf("payment_reminder", { ref: `the instalment on ${ref}`, when: { en: ` on ${String(i.due_date).slice(0, 10)}`, ar: ` في ${String(i.due_date).slice(0, 10)}` } }), priority: "normal", dueInDays: 1, target: { screen: "finance.invoices" } })],
      }
      breaches.push({ subject_key: `instalment_due:${ref}:${String(i.due_date).slice(0, 10)}`, subject_type: "invoice", subject_id: ref, severity: "info", data: { label: ref, advice } })
    }
    const rep: any = await ctx.tryCall("finance.erp_report", { report: "receivables_ageing", period: "today" })
    let ledger = false
    const customers: any[] = []
    const cur = String(rep.ok ? rep.data?.currency ?? ctx.tenant.currency ?? "" : "").toUpperCase()
    const m = (n: number) => `${n.toFixed(3)} ${cur}`.trim()
    if (rep.ok && rep.data?.available === true) {
      ledger = true
      for (const c of rep.data?.data?.customers ?? []) {
        const total = Number(c.total ?? 0)
        if (!(total > 0)) continue
        const overdue = total - Number(c.not_due ?? 0)
        const exposure = Number.isFinite(Number(c.ledger_balance)) ? Number(c.ledger_balance) : total
        customers.push({ ...c, total, overdue, exposure })
      }
    }
    let behaviour = new Map<string, any>()
    if (customers.length) {
      const b: any = await ctx.tryCall("finance.erp_report", { report: "customer_payment_behaviour", period: "this_year" })
      if (b.ok && b.data?.available === true) for (const x of b.data?.data?.customers ?? []) if (x.customer_id) behaviour.set(String(x.customer_id), x)
    }
    // The oldest overdue invoice of each customer carries the order the reminder is attached to.
    const invoiceOf = new Map<string, any>()
    if (customers.length) {
      const r: any = await ctx.tryCall("finance.erp_report", { report: "receivables", period: "today" })
      if (r.ok && r.data?.available === true) {
        const today = ctx.now.toISOString().slice(0, 10)
        for (const x of r.data?.data?.rows ?? []) {
          if (!x.order_id || !(Number(x.outstanding) > 0) || !x.due_date || String(x.due_date).slice(0, 10) >= today) continue
          const cur0 = invoiceOf.get(String(x.customer))
          if (!cur0 || String(x.due_date) < String(cur0.due_date)) invoiceOf.set(String(x.customer), x)
        }
      }
    }
    for (const c of customers.filter((c) => c.overdue > 0 && c.exposure >= Number(ctx.params.exposure_amount)).sort((a, b) => b.exposure - a.exposure).slice(0, 5)) {
      const id = String(c.customer_id ?? c.customer)
      const beh = c.customer_id ? behaviour.get(String(c.customer_id)) : undefined
      const late = beh && Number(beh.late_payments) > 0 ? Number(beh.avg_days_late) : null
      const advice: Advice = {
        what: fill({ en: "{c} owes {t}, of which {o} is overdue (oldest due {d}).", ar: "{c} مدين بمبلغ {t}، منه {o} متأخر (أقدم استحقاق {d})." }, { c: c.customer, t: c.total.toFixed(3), o: c.overdue.toFixed(3), d: String(c.oldest_due_date ?? "").slice(0, 10) || "-" }),
        why: late !== null
          ? { en: `This customer usually pays about ${Math.round(late)} days late, so a firm reminder now is likely needed.`, ar: `يدفع هذا العميل عادة متأخرًا نحو ${Math.round(late)} يومًا لذا يلزم غالبًا تذكير حازم الآن.` }
          : { en: "A large overdue balance is the biggest risk to your cash from a single customer.", ar: "الرصيد المتأخر الكبير أكبر خطر على سيولتك من عميل واحد." },
        recommend: { en: "Call the customer, agree a payment date and hold new credit until then.", ar: "اتصل بالعميل، واتفق على موعد دفع، وأوقف ائتمانًا جديدًا حتى ذلك الحين." },
        specialist: "sales", action: { en: "Open the invoices.", ar: "افتح الفواتير." }, target: { screen: "finance.invoices" },
        supporting: [fact("Customer", "العميل", String(c.customer), "accounting"), fact("Open invoices", "الفواتير المفتوحة", m(c.total), "accounting"), fact("Overdue", "المتأخر", m(c.overdue), "accounting"), fact("Owed after payments and credit", "المستحق بعد الدفعات والرصيد", m(c.exposure), "accounting"), ...(Number(c.d90_plus) > 0 ? [fact("Over 90 days", "أكثر من 90 يومًا", m(Number(c.d90_plus)), "accounting")] : []), ...(beh && beh.avg_days_to_pay !== null && beh.avg_days_to_pay !== undefined ? [fact("Average days to pay", "متوسط أيام الدفع", String(beh.avg_days_to_pay), "accounting")] : [])],
        prepared: [...(invoiceOf.get(String(c.customer)) ? [customerMessage({ id: "collect_balance", label: { en: "Prepare a payment reminder to the customer", ar: "جهّز تذكير دفع للعميل" }, order_id: String(invoiceOf.get(String(c.customer)).order_id), subject: `Payment reminder: ${invoiceOf.get(String(c.customer)).invoice}`, category: "payment", draft: draftOf("payment_reminder", { ref: `invoice ${invoiceOf.get(String(c.customer)).invoice} (${Number(invoiceOf.get(String(c.customer)).outstanding).toFixed(3)} ${cur})`, when: { en: ` since ${String(invoiceOf.get(String(c.customer)).due_date).slice(0, 10)}`, ar: ` منذ ${String(invoiceOf.get(String(c.customer)).due_date).slice(0, 10)}` } }), target: { screen: "finance.invoices" } })] : []), followupTask({ id: "collect_balance", now: ctx.now, label: { en: "Add a collection task for the call", ar: "أضف مهمة تحصيل للاتصال" }, title: `Follow up the balance of ${c.customer}`, detail: `${c.customer} owes ${c.total.toFixed(3)} (${c.overdue.toFixed(3)} overdue)${late !== null ? `; usually pays about ${Math.round(late)} days late` : ""}. Agree a payment date.`, draft: draftOf("payment_reminder", { ref: "your open balance", when: "" }), priority: c.d90_plus > 0 ? "urgent" : "high", dueInDays: 1, target: { screen: "finance.invoices" } })],
      }
      breaches.push({ subject_key: `credit_exposure:${id}`, subject_type: "customer", subject_id: id, severity: "warning", data: { label: String(c.customer), advice } })
    }
    return { breaches, decision: { instalments_soon: soon.length, ledger_available: ledger, customers_with_balance: customers.length } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A customer payment needs attention", ar: "دفعة من عميل تحتاج انتباهًا" }, many: (n) => ({ en: `${n} customer payments need attention`, ar: `${n} دفعات من العملاء تحتاج انتباهًا` }) }, eps)
  },
})
