import { defineSkill } from "../engine"
import { fact } from "../advice"
import { fill } from "../text"
import { ago, awaitingReply, categoryLabel, convTarget, escalateAction, hoursSince, loadConversations, ms, replyAction, sadvice, sbreach, snotice, tagsOf } from "../support-kit"
import type { Breach, L10n } from "../types"

/**
 * Maryam (support): escalation candidates. A customer conversation not yet escalated that shows at least two warning signals:
 * high or urgent priority, a complaint-type tag, a handoff Maryam asked for (complaint, money, a person), a long wait, or a very
 * long thread. Escalating brings Sedra support into the conversation, a decision for a manager, so it is only prepared: the manager
 * edits the reason and runs it. A short reply to the customer is prepared as well (answer first). Escalated conversations are
 * followed by support.escalation_followup.
 */
const HANDOFF = ["complaint", "refund_or_money", "customer_asked_for_person"]
const COMPLAINT = ["complaint", "damaged_item", "wrong_item", "wants_person"]
const SIGNAL: Record<string, { label: L10n; reason: string }> = {
  priority: { label: { en: "high priority", ar: "أولوية عالية" }, reason: "high priority" },
  complaint: { label: { en: "a complaint", ar: "شكوى" }, reason: "complaint" },
  handoff: { label: { en: "the customer needs a person", ar: "العميل يحتاج إلى شخص" }, reason: "customer needs a person" },
  wait: { label: { en: "a long wait for a reply", ar: "انتظار طويل للرد" }, reason: "long wait for a reply" },
  long_thread: { label: { en: "a very long thread", ar: "محادثة طويلة جدًا" }, reason: "long thread without a solution" },
}

export default defineSkill({
  key: "support.escalation_candidates",
  version: "1.0.0",
  specialist: "support",
  kind: "monitor",
  title: { en: "Conversations to escalate", ar: "محادثات تستحق التصعيد" },
  description: {
    en: "Finds conversations that need Sedra support (complaints, long waits, urgent cases) and prepares the escalation with a reason you can edit. You decide.",
    ar: "يجد المحادثات التي تحتاج دعم سيدرا (شكاوى وانتظار طويل وحالات عاجلة) ويجهّز التصعيد بسبب يمكنك تعديله. القرار لك.",
  },
  triggers_text: { en: "Every hour.", ar: "كل ساعة." },
  covers: ["support.escalation_candidates@1"],
  params: {
    wait_hours: { type: "hours", min: 4, max: 168, default: 36, label: { en: "Long wait after", ar: "انتظار طويل بعد" }, help: { en: "A customer waiting this long counts as one warning signal. Customers themselves can escalate after 48 hours.", ar: "انتظار العميل هذه المدة يُعدّ إشارة تحذير. ويستطيع العميل نفسه التصعيد بعد 48 ساعة." } },
    long_thread_messages: { type: "integer", min: 6, max: 100, default: 12, label: { en: "Long thread (messages)", ar: "محادثة طويلة (رسائل)" }, help: { en: "An open conversation with at least this many messages counts as a warning signal.", ar: "المحادثة المفتوحة بهذا العدد من الرسائل أو أكثر تُعدّ إشارة تحذير." } },
  },
  capabilities: ["support.conversations.list"],
  events: [],
  schedule: { every_minutes: 60 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const L = await loadConversations(ctx, { status: "open" })
    if (!L) return { breaches: [], decision: { available: false } }
    const biz = String(ctx.tenant.name ?? "")
    const breaches: Breach[] = []
    for (const c of L.rows) {
      if (c.escalated) continue
      const wait = awaitingReply(c) ? hoursSince(c.last_customer_message_at, ctx.now) : 0
      const sig: string[] = []
      if (c.priority === "urgent" || c.priority === "high") sig.push("priority")
      if (tagsOf(c).some((t) => COMPLAINT.includes(t))) sig.push("complaint")
      if (c.ai_state === "handoff_requested" && HANDOFF.includes(String(c.ai_reason))) sig.push("handoff")
      if (wait >= Number(ctx.params.wait_hours)) sig.push("wait")
      if (Number(c.message_count ?? 0) >= Number(ctx.params.long_thread_messages) && ms(c.created_at) < ctx.now.getTime() - 2 * 864e5) sig.push("long_thread")
      if (sig.length < 2) continue
      const names = sig.map((s) => SIGNAL[s].label)
      const reason = `Needs Sedra support: ${sig.map((s) => SIGNAL[s].reason).join(", ")}.`
      const advice = sadvice({
        what: fill({ en: "A conversation shows {n} warning signals: {s}.", ar: "محادثة تظهر عليها {n} إشارات تحذير: {s}." }, { n: sig.length, s: { en: names.map((x) => x.en).join(", "), ar: names.map((x) => x.ar).join("، ") } }),
        why: { en: "Cases like this can turn into a lost customer, a chargeback or a public complaint if they sit.", ar: "مثل هذه الحالات قد تتحول إلى خسارة عميل أو نزاع دفع أو شكوى علنية إن تُركت." },
        recommend: { en: "Reply first, then ask Sedra support to join if you cannot settle it today.", ar: "أجب أولًا، ثم اطلب انضمام دعم سيدرا إن لم تستطع حلها اليوم." },
        action: { en: "Open the conversation.", ar: "افتح المحادثة." }, target: convTarget(c.id),
        supporting: [fact("Signals", "الإشارات", String(sig.length)), fact("Category", "الفئة", categoryLabel(c).en), ...(wait ? [fact("Customer waiting", "العميل ينتظر", ago(wait).en)] : [])],
        prepared: [replyAction({ id: "reply_before_escalating", conversation_id: c.id, kind: wait >= 12 ? "apology_delay" : "holding", biz }), escalateAction(c.id, reason)],
      })
      breaches.push(sbreach(`escalation_candidate:${c.id}`, "conversation", c.id, sig.length >= 3 || c.priority === "urgent" ? "critical" : "warning", "Escalation candidate", advice, { conversation_id: c.id, signals: sig }))
    }
    return { breaches: breaches.slice(0, 25), decision: { open_conversations: L.rows.length, candidates: breaches.length, truncated: L.truncated } }
  },
  notice: snotice({ en: "A conversation may need escalating", ar: "محادثة قد تحتاج تصعيدًا" }, (n) => ({ en: `${n} conversations may need escalating`, ar: `${n} محادثات قد تحتاج تصعيدًا` })),
})
