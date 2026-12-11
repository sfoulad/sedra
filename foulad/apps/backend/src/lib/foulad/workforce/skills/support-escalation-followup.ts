import { defineSkill } from "../engine"
import { fact } from "../advice"
import { fill } from "../text"
import { ago, categoryLabel, convTarget, hoursSince, loadConversations, ms, replyAction, sadvice, sbreach, snotice, stask, takeAction } from "../support-kit"
import type { Breach } from "../types"

/**
 * Maryam (support): overdue escalations. A conversation Sedra support was brought into (escalated, not de-escalated) that is still
 * open: either the business has not written since the escalation (`reply_after_hours`), or it is still open long after
 * (`overdue_after_hours`). The customer is the one waiting in both cases. Prepared: an update to the customer the person edits and
 * sends, a task, and taking the conversation. One episode per conversation; resolves when it is no longer escalated or open.
 */
export default defineSkill({
  key: "support.escalation_followup",
  version: "1.0.0",
  specialist: "support",
  kind: "monitor",
  title: { en: "Overdue escalations", ar: "تصعيدات متأخرة" },
  description: {
    en: "Watches conversations you escalated to Sedra support and tells you when they stay open or the customer has had no update from you.",
    ar: "يتابع المحادثات التي صعّدتها إلى دعم سيدرا ويبلّغك عندما تبقى مفتوحة أو لا يصل العميل تحديث منك.",
  },
  triggers_text: { en: "Every 2 hours.", ar: "كل ساعتين." },
  covers: ["support.escalation_followup@1"],
  params: {
    reply_after_hours: { type: "hours", min: 1, max: 168, default: 24, label: { en: "Update the customer within", ar: "تحديث العميل خلال" }, help: { en: "After you escalate, the customer should hear from you within this time.", ar: "بعد التصعيد ينبغي أن يسمع العميل منك خلال هذه المدة." } },
    overdue_after_hours: { type: "hours", min: 4, max: 336, default: 48, label: { en: "Escalation overdue after", ar: "التصعيد متأخر بعد" }, help: { en: "An escalation still open after this time is flagged; owners are reminded after twice as long.", ar: "يُنبَّه التصعيد المفتوح بعد هذه المدة؛ ويُذكَّر المالكون بعد ضعفها." } },
  },
  capabilities: ["support.conversations.list"],
  events: [],
  schedule: { every_minutes: 120 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const L = await loadConversations(ctx, { status: "open", escalated: true })
    if (!L) return { breaches: [], decision: { available: false } }
    const replyAfter = Number(ctx.params.reply_after_hours), overdueAfter = Number(ctx.params.overdue_after_hours)
    const biz = String(ctx.tenant.name ?? "")
    const breaches: Breach[] = []
    for (const c of L.rows) {
      const at = c.escalation?.at
      if (!c.escalated || !at || c.escalation?.deescalated_at) continue
      const h = hoursSince(at, ctx.now)
      const silent = !Number.isFinite(ms(c.last_business_reply_at)) || ms(c.last_business_reply_at) < ms(at)
      const noUpdate = silent && h >= replyAfter
      if (!noUpdate && h < overdueAfter) continue
      const advice = sadvice({
        what: fill({ en: noUpdate ? "Escalated {t} ago and the customer has had no update from you ({cat})." : "Escalated {t} ago and still open ({cat}).", ar: noUpdate ? "صُعّدت قبل {t} ولم يصل العميل أي تحديث منك ({cat})." : "صُعّدت قبل {t} وما زالت مفتوحة ({cat})." }, { t: ago(h), cat: categoryLabel(c) }),
        why: { en: "Escalating does not stop the customer waiting. Without an update they assume nobody is working on it.", ar: "التصعيد لا يوقف انتظار العميل. وبدون تحديث يظن أن لا أحد يعمل على الحل." },
        recommend: noUpdate ? { en: "Tell the customer what is happening and when to expect the next step.", ar: "أخبر العميل بما يجري ومتى يتوقع الخطوة التالية." } : { en: "Check what Sedra support asked for, supply it and agree who closes the conversation.", ar: "راجع ما طلبه دعم سيدرا وقدّمه واتفقوا على من يغلق المحادثة." },
        action: { en: "Open the conversation.", ar: "افتح المحادثة." }, target: convTarget(c.id),
        supporting: [fact("Escalated", "منذ التصعيد", ago(h).en), fact("Category", "الفئة", categoryLabel(c).en), fact("Update sent since", "تحديث منذ التصعيد", silent ? "no" : "yes")],
        prepared: noUpdate
          ? [replyAction({ id: "update_customer", conversation_id: c.id, kind: "escalated_update", biz, label: { en: "Update the customer (edit first)", ar: "تحديث العميل (عدّل أولًا)" } }), ...(c.assignee ? [] : [takeAction(c.id)])].slice(0, 2)
          : [stask(ctx, { id: "follow_up_escalation", label: { en: "Add a task to follow up this escalation", ar: "أضف مهمة لمتابعة هذا التصعيد" }, title: "Follow up an escalated conversation", detail: `A conversation escalated ${ago(h).en} ago is still open. Check what Sedra support needs from you and close it.`, priority: "high", dueInDays: 1, target: convTarget(c.id) }), ...(c.assignee ? [] : [takeAction(c.id)])].slice(0, 2),
      })
      breaches.push(sbreach(`escalation_overdue:${c.id}`, "conversation", c.id, noUpdate ? "critical" : "warning", "Overdue escalation", advice, { conversation_id: c.id, hours: Math.round(h), no_update: noUpdate }, [{ level: 1, at: new Date(ms(at) + 2 * overdueAfter * 36e5), to: "owners" }]))
    }
    return { breaches: breaches.slice(0, 25), decision: { escalated_open: L.rows.length, overdue: breaches.length, truncated: L.truncated } }
  },
  notice(ctx, kind, eps) {
    if (kind === "escalated") return { severity: "critical", title: { en: "An escalation is badly overdue", ar: "تصعيد متأخر جدًا" }, body: { en: "A conversation escalated to Sedra support is still open long after it was escalated. Open it and close the loop with the customer.", ar: "محادثة صُعّدت إلى دعم سيدرا ما زالت مفتوحة بعد وقت طويل. افتحها وأغلق الأمر مع العميل." }, requires_action: true, data: { related_specialist: "support", target: { screen: "support.conversations" } } }
    return snotice({ en: "An escalation is overdue", ar: "تصعيد متأخر" }, (n) => ({ en: `${n} escalations are overdue`, ar: `${n} تصعيدات متأخرة` }))(ctx, kind, eps)
  },
})
