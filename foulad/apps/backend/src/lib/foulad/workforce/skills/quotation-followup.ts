import { defineSkill } from "../engine"
import { adviceNotice, fact, type Advice } from "../advice"
import { dayMs, draftOf, followupTask } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): sent quotations that are outstanding or about to expire. Source is the business's accounting ledger
 * (ERP) through finance.quotations.list, so figures are authoritative. A business without an active ledger gets nothing
 * (the capability answers available:false) and the skill stays silent: it never invents a quotation. Never contacts the customer.
 */
export default defineSkill({
  key: "sales.quotation_followup",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Quotation follow-up", ar: "متابعة عروض الأسعار" },
  description: {
    en: "Tells you once about a sent quotation that is about to expire or has had no answer for days, and prepares a follow-up task with a message draft. Needs the accounting ledger; silent without it.",
    ar: "يبلّغك مرة عن عرض سعر مرسل أوشك على الانتهاء أو بلا رد منذ أيام، ويجهّز مهمة متابعة مع مسودة رسالة. يحتاج دفتر الحسابات وصامت بدونه.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["sales.quotation_followup@1"],
  params: {
    expiring_within_days: { type: "integer", min: 1, max: 30, default: 3, label: { en: "Expiring within (days)", ar: "ينتهي خلال (أيام)" }, help: { en: "A sent quotation that expires inside this window is flagged.", ar: "يُنبَّه إلى عرض مرسل ينتهي خلال هذه المدة." } },
    quiet_after_days: { type: "integer", min: 1, max: 60, default: 5, label: { en: "No answer after (days)", ar: "بلا رد بعد (أيام)" }, help: { en: "A sent quotation older than this with no answer is flagged.", ar: "يُنبَّه إلى عرض مرسل أقدم من هذه المدة بلا رد." } },
  },
  capabilities: ["finance.quotations.list", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 360 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const r: any = await ctx.tryCall("finance.quotations.list", { status: "sent", limit: 100 })
    if (!r.ok || r.data?.available === false) return { breaches: [], decision: { available: false, reason: r.data?.reason ?? "unavailable" } }
    const breaches: Breach[] = []
    for (const q of r.data?.items ?? []) {
      const until = q.valid_until ? new Date(`${String(q.valid_until).slice(0, 10)}T23:59:59Z`).getTime() : null
      const sentAt = q.date ? new Date(q.date).getTime() : q.created_at ? new Date(q.created_at).getTime() : null
      const daysLeft = until === null ? null : Math.ceil((until - ctx.now.getTime()) / dayMs)
      const expiring = daysLeft !== null && daysLeft >= 0 && daysLeft <= Number(ctx.params.expiring_within_days)
      const quiet = sentAt !== null && (ctx.now.getTime() - sentAt) / dayMs >= Number(ctx.params.quiet_after_days) && (daysLeft === null || daysLeft >= 0)
      if (!expiring && !quiet) continue
      const ref = q.document ?? q.id
      const total = q.grand_total ? `${q.grand_total} ${q.currency ?? ""}`.trim() : null
      const advice: Advice = {
        what: expiring
          ? fill({ en: "Quotation {r} expires in {d} days and has not been accepted.", ar: "عرض السعر {r} ينتهي خلال {d} أيام ولم يُقبل بعد." }, { r: ref, d: daysLeft as number })
          : fill({ en: "Quotation {r} was sent {d} days ago with no answer.", ar: "عرض السعر {r} أُرسل منذ {d} أيام بلا رد." }, { r: ref, d: Math.floor((ctx.now.getTime() - (sentAt as number)) / dayMs) }),
        why: { en: "Most quotations are won or lost in the first days; a short follow-up often decides it.", ar: "تُحسم معظم عروض الأسعار في الأيام الأولى، ومتابعة قصيرة تحسمها غالبًا." },
        recommend: { en: "Follow up with the customer today, or extend the validity if they need time.", ar: "تابع مع العميل اليوم، أو مدّد الصلاحية إن احتاج وقتًا." },
        specialist: "sales", action: { en: "Open the quotation.", ar: "افتح عرض السعر." }, target: { screen: "quotations.detail", id: q.id },
        supporting: [fact("Quotation", "عرض السعر", ref, "accounting"), ...(total ? [fact("Total", "الإجمالي", total, "accounting")] : []), ...(q.valid_until ? [fact("Valid until", "صالح حتى", String(q.valid_until).slice(0, 10), "accounting")] : [])],
        prepared: [followupTask({ id: "follow_up_quotation", now: ctx.now, label: { en: "A follow-up task with a message draft", ar: "مهمة متابعة مع مسودة رسالة" }, title: `Follow up quotation ${ref}`, detail: `Quotation ${ref}${total ? ` (${total})` : ""} ${expiring ? `expires in ${daysLeft} days` : "has had no answer"}. Contact the customer.`, draft: draftOf("quotation_followup", { ref, valid: q.valid_until ? { en: ` (valid until ${String(q.valid_until).slice(0, 10)})`, ar: ` (صالح حتى ${String(q.valid_until).slice(0, 10)})` } : "" }), priority: expiring ? "high" : "normal", dueInDays: 1, target: { screen: "quotations.detail", id: q.id } })],
      }
      breaches.push({ subject_key: `quotation:${q.id}`, subject_type: "quotation", subject_id: q.id, severity: expiring ? "warning" : "info", data: { label: ref, advice } })
    }
    return { breaches: breaches.slice(0, 25), decision: { available: true, sent: (r.data?.items ?? []).length, flagged: breaches.length } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A quotation needs a follow-up", ar: "عرض سعر يحتاج متابعة" }, many: (n) => ({ en: `${n} quotations need a follow-up`, ar: `${n} عروض أسعار تحتاج متابعة` }) }, eps)
  },
})
