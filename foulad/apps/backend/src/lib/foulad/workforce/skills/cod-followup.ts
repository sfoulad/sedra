import { defineSkill } from "../engine"
import { HOURS, fill, listOf, money } from "../text"
import type { Breach } from "../types"

const LOOKBACK_DAYS = 60

/**
 * Zain (finance): unpaid order follow-up. Consolidates finance.unpaid_followup and finance.cod_collection (one
 * receivables watch over finance.transactions). A cash-on-delivery (or, by setting, any) order still unpaid after the
 * reminder delay opens one episode: finance is told once and a "collect and record the payment" task is added;
 * still unpaid after the escalation delay, the owners are told once. Paid or canceled orders resolve it.
 * Recording money stays a person's act (payments.record); customer reminders need a messaging channel (none today).
 */
export default defineSkill({
  key: "finance.unpaid_followup",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Unpaid order follow-up", ar: "متابعة الطلبات غير المدفوعة" },
  description: {
    en: "Tells the team once when a cash-on-delivery order is still unpaid after the reminder time, adds a task to collect and record the payment, and escalates to the owners if it stays unpaid. It never records money itself.",
    ar: "يبلّغ الفريق مرة واحدة عندما يبقى طلب الدفع عند الاستلام غير مدفوع بعد وقت التذكير، ويضيف مهمة لتحصيل الدفعة وتسجيلها، ويصعّد الأمر إلى المالكين إذا بقي غير مدفوع. لا يسجّل أي مبلغ بنفسه.",
  },
  triggers_text: { en: "When orders are placed, paid or canceled, and every hour.", ar: "عند تسجيل الطلبات أو دفعها أو إلغائها، وكل ساعة." },
  covers: ["finance.unpaid_followup@1", "finance.cod_collection@1"],
  params: {
    remind_after_hours: { type: "hours", min: 1, max: 336, default: 48, label: { en: "Follow up unpaid orders after", ar: "متابعة الطلبات غير المدفوعة بعد" }, help: { en: "Time since the order was placed.", ar: "المدة منذ تسجيل الطلب." } },
    escalate_after_hours: { type: "hours", min: 1, max: 336, default: 72, label: { en: "Escalate to owners after", ar: "التصعيد إلى المالكين بعد" }, help: { en: "Further time after the follow-up.", ar: "مدة إضافية بعد المتابعة." } },
    payment_methods: { type: "enum", default: "cash_on_delivery", options: [{ value: "cash_on_delivery", label: { en: "Cash on delivery only", ar: "الدفع عند الاستلام فقط" } }, { value: "all", label: { en: "Every unpaid order", ar: "كل الطلبات غير المدفوعة" } }], label: { en: "Which orders", ar: "أي الطلبات" }, help: { en: "Online payments that were never completed are included with 'Every unpaid order'.", ar: "تُشمل المدفوعات الإلكترونية غير المكتملة عند اختيار «كل الطلبات غير المدفوعة»." } },
  },
  capabilities: ["finance.transactions", "memory.assignments.save"],
  events: ["order.placed", "order.canceled", "payment.captured"],
  schedule: { every_minutes: 60 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const remind = Number(ctx.params.remind_after_hours) * 3600e3
    const esc = Number(ctx.params.escalate_after_hours) * 3600e3
    const cod = ctx.params.payment_methods === "cash_on_delivery"
    const r: any = await ctx.call("finance.transactions", {
      payment_status: "not_paid", from: new Date(ctx.now.getTime() - LOOKBACK_DAYS * 864e5).toISOString(), to: ctx.now.toISOString(), limit: 200,
      category: "product", environment: ctx.tenant.is_test ? "sandbox" : "production", ...(cod ? { payment_method: "cash_on_delivery" } : {}),
    })
    const breaches: Breach[] = []
    let next: Date | null = null
    for (const x of r.transactions ?? []) {
      if (x.canceled || x.kind !== "order") continue
      const due = new Date(new Date(x.created_at).getTime() + remind)
      if (due > ctx.now) { if (!next || due < next) next = due; continue }
      const escalateAt = new Date(due.getTime() + esc)
      if (escalateAt > ctx.now && (!next || escalateAt < next)) next = escalateAt
      breaches.push({
        subject_key: `order_unpaid:${x.id}`, subject_type: "order", subject_id: x.id, severity: "warning",
        data: { label: x.reference ? `#${String(x.reference).replace(/^#/, "")}` : x.id, amount: x.total_sales, currency_code: x.currency_code, payment_method: x.payment_method, placed_at: x.created_at },
        escalations: [{ level: 1, at: escalateAt, to: "owners" }],
      })
    }
    return { breaches, next_check_at: next, decision: { unpaid_in_window: r.count ?? (r.transactions ?? []).length, overdue: breaches.length, methods: cod ? "cash_on_delivery" : "all", environment: ctx.tenant.is_test ? "sandbox" : "production" } }
  },
  notice(ctx, kind, eps) {
    const items = listOf(eps.map((e: any) => `${e.data?.label ?? e.subject_id} (${money(e.data?.amount ?? "", e.data?.currency_code ?? "")})`), 4)
    if (kind === "opened") return {
      severity: "warning",
      title: { en: eps.length === 1 ? `Order ${eps[0].data?.label} is still unpaid` : `${eps.length} orders are still unpaid`, ar: eps.length === 1 ? `الطلب ${eps[0].data?.label} ما زال غير مدفوع` : `${eps.length} طلبات ما زالت غير مدفوعة` },
      body: fill({ en: "Unpaid after {h}: {items}. A task to collect and record the payment was added.", ar: "غير مدفوعة بعد {h}: {items}. أُضيفت مهمة لتحصيل الدفعة وتسجيلها." }, { h: HOURS(Number(ctx.params.remind_after_hours)), items }),
    }
    if (kind === "escalated") return {
      severity: "warning", title: { en: "Orders still unpaid", ar: "طلبات ما زالت غير مدفوعة" },
      body: fill({ en: "Still unpaid after the follow-up and a further {h}: {items}.", ar: "ما زالت غير مدفوعة بعد المتابعة و{h} إضافية: {items}." }, { h: HOURS(Number(ctx.params.escalate_after_hours)), items }),
    }
    return null
  },
  task(_ctx, e) {
    const n = String(e.data?.label ?? e.subject_id)
    const amt = money(e.data?.amount ?? "", e.data?.currency_code ?? "")
    return { priority: "normal", title: { en: `Collect payment for order ${n}`, ar: `حصّل دفعة الطلب ${n}` }, detail: { en: `Order ${n} (${amt}) is unpaid. When the money is received, record it on the order; this task closes by itself once the order is paid or canceled.`, ar: `الطلب ${n} (${amt}) غير مدفوع. عند استلام المبلغ سجّله على الطلب؛ تُغلق هذه المهمة تلقائيًا عند دفع الطلب أو إلغائه.` } }
  },
})
