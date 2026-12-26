import { reportIncomplete } from "../../currency-totals"
import { defineSkill } from "../engine"
import { adviceNotice, adviceRecommendation, type Advice, taskAction, fact } from "../advice"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Khalid (manager): the business's financial health, from the figures Sedra already holds. Reads only:
 * - finance.installments.outstanding (customer instalments past their due date, from the ledger's payment plans),
 * - accounting.sync_status (sales that could not reach the books, or books that disagree with Sedra),
 * - reports.sales_summary (refunds as a share of sales, in the business currency).
 * Where accounting is not active for the business (not eligible, not set up, or real-merchant activation off) the
 * ledger checks say nothing: no figure is invented and nothing is simulated. Money is never moved or recorded here;
 * follow-up belongs to Zain (finance) and to people.
 */
export default defineSkill({
  key: "manager.financial_health_watch",
  version: "1.0.0",
  specialist: "manager",
  kind: "monitor",
  title: { en: "Financial health", ar: "الصحة المالية" },
  description: {
    en: "Tells you once about overdue customer instalments, sales that did not reach your accounting books, and an unusually high share of refunds, with what to do. Silent where accounting is not active.",
    ar: "يبلّغك مرة واحدة عن أقساط العملاء المتأخرة، والمبيعات التي لم تصل إلى دفاترك المحاسبية، ونسبة المبالغ المستردة المرتفعة على غير المعتاد، مع ما يجب فعله. صامت حيث المحاسبة غير مفعّلة.",
  },
  triggers_text: { en: "When payments arrive, and every 3 hours.", ar: "عند وصول المدفوعات، وكل 3 ساعات." },
  covers: ["manager.financial_health_watch@1"],
  params: {
    refund_share: { type: "percentage", min: 5, max: 50, default: 15, label: { en: "Raise refunds above", ar: "التنبيه عند استردادات تتجاوز" }, help: { en: "Share of the last 30 days' sales given back.", ar: "نسبة المبيعات المستردة خلال آخر 30 يومًا." } },
    min_orders: { type: "integer", min: 5, max: 200, default: 10, label: { en: "Orders needed first", ar: "الطلبات اللازمة أولًا" }, help: { en: "Orders in the period before judging refunds.", ar: "عدد الطلبات قبل الحكم على الاستردادات." } },
  },
  capabilities: ["finance.installments.outstanding", "accounting.sync_status", "reports.sales_summary", "memory.recommendations.propose"],
  events: ["payment.captured"],
  schedule: { every_minutes: 180 },
  notify: "owners",
  async evaluate(ctx) {
    const breaches: Breach[] = []
    const decision: Record<string, unknown> = {}
    const openedAt = await ctx.openedAt()
    const inst: any = await ctx.tryCall("finance.installments.outstanding", { status: "overdue" })
    if (inst.ok && inst.data?.available && Number(inst.data?.counts?.overdue) > 0) {
      const n = Number(inst.data.counts.overdue), total = inst.data.overdue_total_bhd
      const advice: Advice = {
        what: fill({ en: "{n} customer instalments are overdue{t}.", ar: "{n} من أقساط العملاء متأخرة{t}." }, { n, t: total ? { en: ` (${total} BHD)`, ar: ` (${total} دينار)` } : "" }),
        why: { en: "The longer an instalment is unpaid the less likely it is collected, and it ties up your cash.", ar: "كلما طال تأخر القسط قلّ احتمال تحصيله وتجمّد سيولتك." },
        recommend: { en: "Contact the customers with overdue instalments and record each payment when it arrives.", ar: "تواصل مع العملاء أصحاب الأقساط المتأخرة وسجّل كل دفعة عند وصولها." },
        specialist: "finance", action: { en: "Open the outstanding instalments.", ar: "افتح الأقساط المستحقة." }, target: { screen: "finance.installments" },
      }
      advice.supporting = [fact("Overdue instalments", "أقساط متأخرة", n), ...(total ? [fact("Overdue amount (BHD)", "المبلغ المتأخر (دينار)", total)] : [])]
      advice.prepared = [taskAction({ id: "collect_instalments", now: ctx.now, label: { en: "A task to follow up the overdue instalments", ar: "مهمة لمتابعة الأقساط المتأخرة" }, preview: { en: "A high-priority task is added to your work list, due in two days.", ar: "ستُضاف مهمة عالية الأولوية إلى قائمة عملك تستحق خلال يومين." }, title: "Follow up overdue instalments", detail: `${n} customer instalments are overdue${total ? ` (${total} BHD)` : ""}. Contact each customer and record every payment when it arrives.`, priority: "high", dueInDays: 2, target: { screen: "finance.installments" } })]
      breaches.push({ subject_key: "fin:overdue_instalments", subject_type: "instalments", subject_id: "overdue", severity: "warning", data: { label: "Overdue instalments", advice, count: n, total_bhd: total ?? null }, escalations: [{ level: 1, at: new Date((openedAt.get("fin:overdue_instalments") ?? ctx.now).getTime() + 7 * 864e5), to: "owners" }] })
    }
    decision.instalments = inst.ok ? (inst.data?.available ? { overdue: inst.data?.counts?.overdue ?? 0 } : { available: false }) : { available: false }
    const sync: any = await ctx.tryCall("accounting.sync_status", {})
    if (sync.ok && sync.data?.provisioning?.state === "ready") {
      const o = sync.data.outbox ?? {}
      const dead = Number(o.dead_letter ?? 0), rec = Number(o.reconciliation_required ?? 0), mismatch = Number(sync.data.reconcile?.mismatch ?? 0)
      if (dead > 0 || mismatch > 0) {
        const advice: Advice = {
          what: fill({ en: "{n} sales or payments could not be recorded in your accounting books.", ar: "تعذّر تسجيل {n} من المبيعات أو المدفوعات في دفاترك المحاسبية." }, { n: dead + mismatch }),
          why: { en: "Your reports and VAT figures will be wrong until they are recorded.", ar: "ستكون تقاريرك وأرقام الضريبة غير صحيحة إلى أن تُسجَّل." },
          recommend: { en: "Ask for the failed records to be sent again; a manager approves it.", ar: "اطلب إعادة إرسال السجلات الفاشلة؛ يوافق عليها مدير." },
          specialist: "finance", action: { en: "Open accounting status and retry the failed records.", ar: "افتح حالة المحاسبة وأعد إرسال السجلات الفاشلة." }, target: { screen: "accounting.status", capability: "accounting.retry_failed" },
          prepared: [{
            id: "retry_failed", label: { en: "Send the failed records again", ar: "إعادة إرسال السجلات الفاشلة" },
            preview: fill({ en: "{n} failed records will be put back in line for delivery to your books. A manager approves first.", ar: "سيُعاد {n} من السجلات الفاشلة إلى قائمة الإرسال إلى دفاترك بعد موافقة مدير." }, { n: dead + mismatch }),
            capability: "accounting.retry_failed", input: {}, requires_approval: true, target: { screen: "accounting.status" },
          }],
        }
        breaches.push({ subject_key: "fin:books_out_of_sync", subject_type: "accounting", subject_id: "sync", severity: "warning", data: { label: "Books out of sync", advice, dead_letter: dead, mismatch } })
      }
      if (rec > 0) {
        const advice: Advice = {
          what: fill({ en: "{n} refunds or chargebacks for earlier sales are waiting to be posted to your books.", ar: "{n} من المبالغ المستردة أو الاعتراضات على مبيعات سابقة بانتظار تسجيلها في دفاترك." }, { n: rec }),
          why: { en: "Until they are posted your books show more income than you kept.", ar: "إلى أن تُسجَّل تُظهر دفاترك دخلًا أكبر مما احتفظت به." },
          recommend: { en: "Have your accountant review and post them.", ar: "اطلب من محاسبك مراجعتها وتسجيلها." },
          specialist: "finance", action: { en: "Open accounting status.", ar: "افتح حالة المحاسبة." }, target: { screen: "accounting.status" },
        }
        advice.prepared = [taskAction({ id: "review_reconciliation", now: ctx.now, label: { en: "A task to review the reconciliation", ar: "مهمة لمراجعة المطابقة" }, preview: { en: "A task is added to your work list, due in three days.", ar: "ستُضاف مهمة إلى قائمة عملك تستحق خلال ثلاثة أيام." }, title: "Review accounting reconciliation", detail: "Your accounting books ask for a reconciliation review. Open accounting status and resolve the differences.", priority: "normal", dueInDays: 3, target: { screen: "accounting.status" } })]
        breaches.push({ subject_key: "fin:reconciliation_required", subject_type: "accounting", subject_id: "reconciliation", severity: "info", data: { label: "Entries to post", advice, count: rec } })
      }
      decision.books = { dead_letter: dead, mismatch, reconciliation_required: rec }
    } else decision.books = { available: false, state: sync.ok ? sync.data?.provisioning?.state ?? "none" : "unavailable" }
    const s: any = await ctx.tryCall("reports.sales_summary", {})
    if (s.ok && reportIncomplete(s.data)) decision.refund_share_skipped = "incomplete_report"
    else if (s.ok && s.data?.mixed_currency === true) decision.refund_share_skipped = "mixed_currency"
    else if (s.ok && Number(s.data?.orders) >= Number(ctx.params.min_orders) && Number(s.data?.revenue) > 0) {
      const share = Math.round((Number(s.data.refunded) / Number(s.data.revenue)) * 1000) / 10
      decision.refund_share = share
      if (share >= Number(ctx.params.refund_share)) {
        const cur = String(s.data.currency_code ?? ctx.tenant.currency).toUpperCase()
        const advice: Advice = {
          what: fill({ en: "{p}% of the last 30 days' sales were refunded ({r} {c} of {t} {c}).", ar: "{p}% من مبيعات آخر 30 يومًا تم استردادها ({r} {c} من {t} {c})." }, { p: share, r: s.data.refunded, t: s.data.revenue, c: cur }),
          why: { en: "A high refund share usually points to a product, delivery or description problem that keeps costing you.", ar: "ارتفاع نسبة الاسترداد يشير عادة إلى مشكلة في منتج أو توصيل أو وصف تكلّفك باستمرار." },
          recommend: { en: "Find which products or orders are refunded most and fix the cause.", ar: "حدّد المنتجات أو الطلبات الأكثر استردادًا وعالج السبب." },
          specialist: "support", action: { en: "Open the sales report and the refunded orders.", ar: "افتح تقرير المبيعات والطلبات المستردة." }, target: { screen: "reports.sales" },
        }
        advice.supporting = [fact("Refund share, last 30 days", "نسبة الاسترداد آخر 30 يومًا", `${share}%`), fact(`Refunded (${cur})`, `المسترد (${cur})`, s.data.refunded), fact(`Sales (${cur})`, `المبيعات (${cur})`, s.data.revenue), fact("Orders", "الطلبات", s.data.orders)]
        advice.prepared = [taskAction({ id: "review_refunds", now: ctx.now, label: { en: "A task to find the cause of the refunds", ar: "مهمة لمعرفة سبب الاستردادات" }, preview: { en: "A task is added to your work list, due in five days.", ar: "ستُضاف مهمة إلى قائمة عملك تستحق خلال خمسة أيام." }, title: "Find why so many orders are refunded", detail: `${share}% of the last 30 days' sales were refunded. Review the refunded orders, find the products or deliveries involved and fix the cause.`, priority: "high", dueInDays: 5, target: { screen: "reports.sales" } })]
        breaches.push({ subject_key: "fin:refund_share", subject_type: "refunds", subject_id: "30d", severity: "warning", data: { label: "High refund share", advice, share, refunded: s.data.refunded, revenue: s.data.revenue, currency: cur } })
      }
    } else decision.refund_share = null
    return { breaches, decision }
  },
  notice(_ctx, kind, eps) {
    if (kind === "escalated") return { severity: "warning", title: { en: "Overdue instalments are still unpaid", ar: "ما زالت الأقساط المتأخرة غير مدفوعة" }, body: { en: "Instalments have stayed overdue for a week. Please follow up with the customers.", ar: "بقيت أقساط متأخرة لأسبوع. يرجى متابعة العملاء." }, requires_action: true }
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A financial point needs attention", ar: "أمر مالي يحتاج انتباهك" }, many: (n) => ({ en: `${n} financial points need attention`, ar: `${n} أمور مالية تحتاج انتباهك` }) }, eps)
  },
  recommend(_ctx, ep) {
    const a = ep.data?.advice as Advice | undefined
    if (!a || ep.subject_key === "fin:reconciliation_required") return null
    return adviceRecommendation("operations", a, [{ source: ep.subject_key.includes("refund") ? "reports.sales_summary" : ep.subject_key.includes("instalments") ? "finance.installments.outstanding" : "accounting.sync_status", summary: String(a.what.en).slice(0, 400) }])
  },
})
