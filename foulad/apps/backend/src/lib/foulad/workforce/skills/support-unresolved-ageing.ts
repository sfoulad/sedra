import { defineSkill } from "../engine"
import { fact } from "../advice"
import { fill } from "../text"
import { ago, awaitingReply, categoryLabel, convTarget, hoursSince, loadConversations, ms, replyAction, resolveAction, sadvice, sbreach, snotice, stask, takeAction, DAY } from "../support-kit"
import type { Breach } from "../types"

/**
 * Maryam (support): unresolved conversations that have aged. Two cases, one episode per conversation:
 *  - waiting on the customer: the business answered and the customer has been silent for `waiting_customer_days`;
 *  - open for a long time: still open `open_days` after it started although the business is engaged.
 * A conversation whose customer is still waiting for a reply belongs to support.unanswered_conversations, an escalated one to
 * support.escalation_followup. Prepared: a check-in reply the person edits and sends, and marking the conversation resolved
 * (no message to the customer), or taking it and a task.
 */
export default defineSkill({
  key: "support.unresolved_ageing",
  version: "1.0.0",
  specialist: "support",
  kind: "monitor",
  title: { en: "Unresolved conversations", ar: "محادثات لم تُحل" },
  description: {
    en: "Finds conversations that stay open too long, or where the customer has gone quiet, and prepares a check-in message or closing step for you.",
    ar: "يجد المحادثات التي تبقى مفتوحة طويلًا أو التي سكت فيها العميل، ويجهّز لك رسالة متابعة أو خطوة إغلاق.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["support.unresolved_ageing@1"],
  params: {
    open_days: { type: "integer", min: 1, max: 90, default: 5, label: { en: "Open for (days)", ar: "مفتوحة منذ (أيام)" }, help: { en: "A conversation still open after this many days is flagged.", ar: "تُنبَّه المحادثة التي بقيت مفتوحة بعد هذه المدة." } },
    waiting_customer_days: { type: "integer", min: 1, max: 60, default: 7, label: { en: "Customer silent for (days)", ar: "العميل صامت منذ (أيام)" }, help: { en: "After you replied, the customer has not written back for this long.", ar: "بعد ردّك لم يكتب العميل منذ هذه المدة." } },
  },
  capabilities: ["support.conversations.list"],
  events: [],
  schedule: { every_minutes: 360 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const L = await loadConversations(ctx, { status: "open" })
    if (!L) return { breaches: [], decision: { available: false } }
    const openDays = Number(ctx.params.open_days), silentDays = Number(ctx.params.waiting_customer_days)
    const biz = String(ctx.tenant.name ?? "")
    const breaches: Breach[] = []
    for (const c of L.rows) {
      if (c.escalated || awaitingReply(c)) continue
      const created = (ctx.now.getTime() - ms(c.created_at)) / DAY
      const replied = Number.isFinite(ms(c.last_business_reply_at))
      const silent = replied ? hoursSince(c.last_business_reply_at, ctx.now) / 24 : 0
      const waitingCustomer = replied && silent >= silentDays
      if (!waitingCustomer && !(c.status === "open" && created >= openDays)) continue
      const h = (waitingCustomer ? silent : created) * 24
      const advice = waitingCustomer
        ? sadvice({
            what: fill({ en: "The customer has not answered for {t} after your reply ({cat}).", ar: "لم يرد العميل منذ {t} بعد ردّك ({cat})." }, { t: ago(h), cat: categoryLabel(c) }),
            why: { en: "An open conversation nobody is working on hides the real workload and your response figures.", ar: "المحادثة المفتوحة التي لا يعمل عليها أحد تُخفي حجم العمل الحقيقي وأرقام استجابتك." },
            recommend: { en: "Send one friendly check-in; if there is still no answer, mark the conversation resolved. It reopens if the customer writes again.", ar: "أرسل رسالة متابعة ودية؛ وإن لم يصل رد فضع علامة تم الحل. تُعاد فتحها إن كتب العميل." },
            action: { en: "Open the conversation.", ar: "افتح المحادثة." }, target: convTarget(c.id),
            supporting: [fact("Customer silent", "صمت العميل", ago(h).en), fact("Category", "الفئة", categoryLabel(c).en), fact("Status", "الحالة", String(c.status))],
            prepared: [replyAction({ id: "check_in", conversation_id: c.id, kind: "check_in", biz, label: { en: "Send a check-in (edit first)", ar: "إرسال رسالة متابعة (عدّل أولًا)" } }), resolveAction(c.id, "No reply from the customer after our follow-up.")],
          })
        : sadvice({
            what: fill({ en: "A conversation has been open for {t} ({cat}).", ar: "محادثة مفتوحة منذ {t} ({cat})." }, { t: ago(h), cat: categoryLabel(c) }),
            why: { en: "Long-running issues usually mean something is blocked: a decision, stock, a delivery or a refund.", ar: "القضايا الطويلة تعني عادة أن شيئًا معطّل: قرار أو مخزون أو توصيل أو استرداد." },
            recommend: { en: "Find what is blocking it, tell the customer where it stands and set a date.", ar: "اعرف ما يعطّلها، وأبلغ العميل بالوضع وحدّد موعدًا." },
            action: { en: "Open the conversation.", ar: "افتح المحادثة." }, target: convTarget(c.id),
            supporting: [fact("Open for", "مفتوحة منذ", ago(h).en), fact("Category", "الفئة", categoryLabel(c).en), fact("Messages", "الرسائل", String(c.message_count ?? 0)), fact("Assigned", "مُسندة", c.assignee ? "yes" : "no")],
            prepared: [...(c.assignee ? [] : [takeAction(c.id)]), stask(ctx, { id: "review_conversation", label: { en: "Add a task to unblock this conversation", ar: "أضف مهمة لحل عائق هذه المحادثة" }, title: "Unblock an open customer conversation", detail: `A customer conversation (${categoryLabel(c).en}) has been open for ${ago(h).en}. Find what blocks it and update the customer.`, priority: "normal", dueInDays: 2, target: convTarget(c.id) })].slice(0, 2),
          })
      breaches.push(sbreach(`unresolved:${c.id}`, "conversation", c.id, waitingCustomer ? "info" : "warning", "Unresolved conversation", advice, { conversation_id: c.id, kind: waitingCustomer ? "waiting_customer" : "open_long", age_hours: Math.round(h) }))
    }
    breaches.sort((a: any, b: any) => b.data.age_hours - a.data.age_hours)
    return { breaches: breaches.slice(0, 25), decision: { open_conversations: L.rows.length, flagged: breaches.length, truncated: L.truncated } }
  },
  notice: snotice({ en: "A conversation is stuck open", ar: "محادثة عالقة مفتوحة" }, (n) => ({ en: `${n} conversations are unresolved`, ar: `${n} محادثات لم تُحل` }), "info"),
})
