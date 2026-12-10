import { defineSkill } from "../engine"
import { adviceNotice, fact, type Advice } from "../advice"
import { dayMs, draftOf, followupTask } from "../sales-kit"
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
      const advice: Advice = {
        what: fill({ en: "An instalment on {r} of {a} falls due on {d}.", ar: "قسط على {r} بقيمة {a} يستحق في {d}." }, { r: ref, a: String(i.remaining), d: String(i.due_date).slice(0, 10) }),
        why: { en: "A friendly reminder before the date keeps payments on time.", ar: "تذكير ودّي قبل الموعد يُبقي الدفعات في وقتها." },
        recommend: { en: "Send the customer a reminder a day or two before.", ar: "أرسل للعميل تذكيرًا قبل يوم أو يومين." },
        specialist: "sales", action: { en: "Open the invoice.", ar: "افتح الفاتورة." }, target: { screen: "finance.invoices" },
        supporting: [fact("Invoice", "الفاتورة", ref, "accounting"), fact("Remaining", "المتبقي", String(i.remaining), "accounting"), fact("Due", "الاستحقاق", String(i.due_date).slice(0, 10), "accounting")],
        prepared: [followupTask({ id: "remind_instalment", now: ctx.now, label: { en: "A reminder task with a message draft", ar: "مهمة تذكير مع مسودة رسالة" }, title: `Remind about instalment on ${ref}`, detail: `Instalment of ${i.remaining} on ${ref} is due ${String(i.due_date).slice(0, 10)}.`, draft: draftOf("payment_reminder", { ref: `the instalment on ${ref}`, when: { en: ` on ${String(i.due_date).slice(0, 10)}`, ar: ` في ${String(i.due_date).slice(0, 10)}` } }), priority: "normal", dueInDays: 1, target: { screen: "finance.invoices" } })],
      }
      breaches.push({ subject_key: `instalment_due:${ref}:${String(i.due_date).slice(0, 10)}`, subject_type: "invoice", subject_id: ref, severity: "info", data: { label: ref, advice } })
    }
    const rep: any = await ctx.tryCall("finance.erp_report", { report: "receivables" })
    let ledger = false
    const byCustomer = new Map<string, { total: number; overdue: number }>()
    if (rep.ok && rep.data?.available !== false) {
      ledger = true
      for (const r of rep.data?.rows ?? rep.data?.data?.rows ?? []) {
        const out = Number(r.outstanding ?? 0)
        if (!(out > 0)) continue
        const cu = String(r.customer ?? "")
        const cur = byCustomer.get(cu) ?? { total: 0, overdue: 0 }
        cur.total += out
        if (r.due_date && new Date(r.due_date).getTime() < ctx.now.getTime()) cur.overdue += out
        byCustomer.set(cu, cur)
      }
      for (const [cu, v] of [...byCustomer].sort((a, b) => b[1].total - a[1].total).slice(0, 5)) {
        if (v.total < Number(ctx.params.exposure_amount) || v.overdue <= 0) continue
        const advice: Advice = {
          what: fill({ en: "{c} owes {t}, of which {o} is overdue.", ar: "{c} مدين بمبلغ {t}، منه {o} متأخر." }, { c: cu, t: v.total.toFixed(3), o: v.overdue.toFixed(3) }),
          why: { en: "A large overdue balance is the biggest risk to your cash from a single customer.", ar: "الرصيد المتأخر الكبير أكبر خطر على سيولتك من عميل واحد." },
          recommend: { en: "Call the customer, agree a payment date and hold new credit until then.", ar: "اتصل بالعميل، واتفق على موعد دفع، وأوقف ائتمانًا جديدًا حتى ذلك الحين." },
          specialist: "sales", action: { en: "Open the invoices.", ar: "افتح الفواتير." }, target: { screen: "finance.invoices" },
          supporting: [fact("Customer", "العميل", cu, "accounting"), fact("Open balance", "الرصيد المفتوح", v.total.toFixed(3), "accounting"), fact("Overdue", "المتأخر", v.overdue.toFixed(3), "accounting")],
          prepared: [followupTask({ id: "collect_balance", now: ctx.now, label: { en: "A collection task with a message draft", ar: "مهمة تحصيل مع مسودة رسالة" }, title: `Follow up the balance of ${cu}`, detail: `${cu} owes ${v.total.toFixed(3)} (${v.overdue.toFixed(3)} overdue). Agree a payment date.`, draft: draftOf("payment_reminder", { ref: "your open balance", when: "" }), priority: "high", dueInDays: 1, target: { screen: "finance.invoices" } })],
        }
        breaches.push({ subject_key: `credit_exposure:${cu}`, subject_type: "customer", subject_id: cu, severity: "warning", data: { label: cu, advice } })
      }
    }
    return { breaches, decision: { instalments_soon: soon.length, ledger_available: ledger, customers_with_balance: byCustomer.size } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A customer payment needs attention", ar: "دفعة من عميل تحتاج انتباهًا" }, many: (n) => ({ en: `${n} customer payments need attention`, ar: `${n} دفعات من العملاء تحتاج انتباهًا` }) }, eps)
  },
})
