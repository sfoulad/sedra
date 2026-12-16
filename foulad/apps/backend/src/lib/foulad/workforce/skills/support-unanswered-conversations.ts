import { defineSkill } from "../engine"
import { fact } from "../advice"
import { fill } from "../text"
import { ago, awaitingReply, categoryLabel, convTarget, hoursSince, loadConversations, ms, orderFactRows, ordersFor, orderOf, priorityLabel, replyAction, sadvice, sbreach, snotice, takeAction } from "../support-kit"
import type { Breach } from "../types"

/**
 * Maryam (support): customer conversations still waiting for a reply (SLA ageing). A conversation is waiting when the customer wrote
 * last and nobody on the business side has answered since. One episode per conversation; it resolves when the business replies.
 * Escalated conversations belong to support.escalation_followup. Prepared: a short reply the person edits and sends as themselves,
 * and taking the conversation. Nothing is sent to the customer by Maryam.
 */
export default defineSkill({
  key: "support.unanswered_conversations",
  version: "1.0.0",
  specialist: "support",
  kind: "monitor",
  title: { en: "Customers waiting for a reply", ar: "عملاء ينتظرون الرد" },
  description: {
    en: "Tells you when a customer message has waited too long for an answer, with a short reply you can edit and send. Nothing is sent without you.",
    ar: "يبلّغك عندما تنتظر رسالة عميل جوابًا أكثر من اللازم، مع رد قصير يمكنك تعديله وإرساله. لا يُرسل شيء دون موافقتك.",
  },
  triggers_text: { en: "Every 30 minutes.", ar: "كل 30 دقيقة." },
  covers: ["support.unanswered_conversations@1"],
  params: {
    respond_within_hours: { type: "hours", min: 1, max: 72, default: 4, label: { en: "Reply target", ar: "هدف الرد" }, help: { en: "A customer message waiting longer than this is flagged.", ar: "تُنبَّه الرسالة التي تنتظر أكثر من هذه المدة." } },
    urgent_after_hours: { type: "hours", min: 2, max: 168, default: 24, label: { en: "Urgent after", ar: "عاجل بعد" }, help: { en: "After this wait the alert becomes urgent.", ar: "بعد هذه المدة يصبح التنبيه عاجلًا." } },
    owner_after_hours: { type: "hours", min: 4, max: 336, default: 48, label: { en: "Remind the owners after", ar: "تذكير المالكين بعد" }, help: { en: "Owners are told once if the customer is still waiting.", ar: "يُبلَّغ المالكون مرة إن بقي العميل ينتظر." } },
  },
  capabilities: ["support.conversations.list", "orders.get"],
  events: [],
  schedule: { every_minutes: 30 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const L = await loadConversations(ctx, { status: "open" })
    if (!L) return { breaches: [], decision: { available: false } }
    const target = Number(ctx.params.respond_within_hours), urgent = Number(ctx.params.urgent_after_hours), ownerAfter = Number(ctx.params.owner_after_hours)
    const waiting = L.rows.filter((c) => !c.escalated && awaitingReply(c) && hoursSince(c.last_customer_message_at, ctx.now) >= target)
      .sort((a, b) => ms(a.last_customer_message_at) - ms(b.last_customer_message_at)).slice(0, 25)
    const orders = await ordersFor(ctx, waiting.slice(0, 10), 10)
    const biz = String(ctx.tenant.name ?? "")
    const breaches: Breach[] = waiting.map((c) => {
      const h = hoursSince(c.last_customer_message_at, ctx.now)
      const o = orders.get(orderOf(c) ?? "")
      const critical = h >= urgent || c.priority === "urgent"
      const draftWaiting = !!c.suggestion?.draft_message_id && ms(c.suggestion.at) >= ms(c.last_customer_message_at)
      const advice = sadvice({
        what: fill({ en: "A customer has been waiting {t} for a reply ({cat}).", ar: "عميل ينتظر ردًا منذ {t} ({cat})." }, { t: ago(h), cat: categoryLabel(c) }),
        why: { en: "A slow answer costs trust and sales. After 48 hours of silence the customer can also bring Sedra support into the conversation.", ar: "الرد البطيء يكلفك الثقة والمبيعات. وبعد 48 ساعة من الصمت يستطيع العميل إشراك دعم سيدرا في المحادثة." },
        recommend: h >= target * 2 || critical
          ? { en: "Reply today: apologise for the wait and say when the full answer will come.", ar: "أجب اليوم: اعتذر عن التأخر وحدّد متى يصل الجواب الكامل." }
          : { en: "Send a short reply now, even if the full answer needs more time.", ar: "أرسل ردًا قصيرًا الآن حتى لو احتاج الجواب الكامل وقتًا." },
        action: { en: "Open the conversation and reply.", ar: "افتح المحادثة وأجب." }, target: convTarget(c.id),
        supporting: [fact("Waiting", "مدة الانتظار", `${ago(h).en}`), fact("Category", "الفئة", categoryLabel(c).en), fact("Priority", "الأولوية", (priorityLabel[c.priority] ?? priorityLabel.normal).en), ...(draftWaiting ? [fact("Suggested reply", "رد مقترح", "waiting in the conversation")] : []), ...orderFactRows(o)],
        prepared: [replyAction({ id: "reply_waiting", conversation_id: c.id, kind: h >= target * 2 || critical ? "apology_delay" : "holding", biz, label: { en: "Reply to the customer (edit first)", ar: "الرد على العميل (عدّل أولًا)" } }), ...(c.assignee ? [] : [takeAction(c.id)])].slice(0, 2),
      })
      return sbreach(`unanswered:${c.id}`, "conversation", c.id, critical ? "critical" : "warning", "Customer waiting", advice, { conversation_id: c.id, order_id: orderOf(c), waiting_hours: Math.round(h) },
        [{ level: 1, at: new Date(ms(c.last_customer_message_at) + ownerAfter * 36e5), to: "owners" }])
    })
    return { breaches, decision: { open_conversations: L.rows.length, waiting: waiting.length, truncated: L.truncated } }
  },
  notice(ctx, kind, eps, level) {
    if (kind === "escalated") return { severity: "critical", title: { en: "A customer is still waiting for a reply", ar: "عميل ما زال ينتظر الرد" }, body: { en: "A customer message has had no answer for much longer than your reply target. Open the conversation and reply.", ar: "رسالة عميل بلا رد منذ مدة أطول بكثير من هدف الرد. افتح المحادثة وأجب." }, requires_action: true, data: { related_specialist: "support", target: { screen: "support.conversations" } } }
    return snotice({ en: "A customer is waiting for a reply", ar: "عميل ينتظر الرد" }, (n) => ({ en: `${n} customers are waiting for a reply`, ar: `${n} عملاء ينتظرون الرد` }))(ctx, kind, eps)
  },
})
