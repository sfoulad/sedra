import { defineSkill } from "../engine"
import { DAY, ago, awaitingReply, loadConversations, ms } from "../support-kit"
import { loadFacts, summarize } from "../support-metrics"
import { join } from "../text"
import type { L10n } from "../types"

/**
 * Maryam (support): the weekly service briefing, once a week on the chosen day to the managers and owners: conversations opened and
 * resolved, what waits now, escalations, the median first-reply and resolution times, the reopen rate and the return requests
 * still open. Counts and times only. Silent when there was no support activity at all. The alert for a missed target is
 * support.service_quality. No AI.
 */
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]
const dayLabel = (d: string, en: string, ar: string) => ({ value: d, label: { en, ar } })
export function localWeekday(now: Date, tz: string): string {
  try { return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(now).slice(0, 3).toLowerCase() } catch { return DAYS[now.getUTCDay()] }
}

export default defineSkill({
  key: "support.weekly_briefing",
  version: "1.0.0",
  specialist: "support",
  kind: "scheduled",
  title: { en: "Weekly support briefing", ar: "الملخص الأسبوعي للدعم" },
  description: {
    en: "Once a week: new and resolved conversations, what is waiting, escalations, reply and resolution times, reopened conversations and open returns.",
    ar: "مرة أسبوعيًا: المحادثات الجديدة والمحلولة، وما ينتظر، والتصعيدات، وأزمنة الرد والحل، والمحادثات المعاد فتحها، والإرجاعات المفتوحة.",
  },
  triggers_text: { en: "Once a week, on the chosen day, at the chosen time.", ar: "مرة أسبوعيًا في اليوم والوقت المختارين." },
  covers: ["support.weekly_briefing@1"],
  params: {
    time_of_day: { type: "time_of_day", default: "09:00", label: { en: "Delivery time", ar: "وقت الإرسال" }, help: { en: "In the business's time zone.", ar: "بتوقيت النشاط." } },
    weekday: { type: "enum", default: "sun", options: [dayLabel("sun", "Sunday", "الأحد"), dayLabel("mon", "Monday", "الاثنين"), dayLabel("tue", "Tuesday", "الثلاثاء"), dayLabel("wed", "Wednesday", "الأربعاء"), dayLabel("thu", "Thursday", "الخميس"), dayLabel("fri", "Friday", "الجمعة"), dayLabel("sat", "Saturday", "السبت")], label: { en: "Day of the week", ar: "يوم الأسبوع" }, help: { en: "The briefing covers the 7 days before this day.", ar: "يغطي الملخص الأيام السبعة التي تسبق هذا اليوم." } },
    first_response_hours: { type: "hours", min: 1, max: 72, default: 8, label: { en: "First reply target", ar: "هدف أول رد" }, help: { en: "Used for the share of first replies on time.", ar: "يُستخدم لنسبة أول رد في الوقت." } },
  },
  capabilities: ["support.conversations.list", "support.conversations.get", "orders.customer_requests.list"],
  events: [],
  schedule: { daily_at_param: "time_of_day" },
  async run(ctx) {
    if (localWeekday(ctx.now, ctx.tenant.timezone) !== ctx.params.weekday) return { decision: { skipped: "not_the_day" } }
    const since = new Date(ctx.now.getTime() - 7 * DAY)
    const week = await loadConversations(ctx, { status: "all", since })
    if (!week) return { decision: { skipped: "helpdesk_unavailable" } }
    const open = await loadConversations(ctx, { status: "open" })
    const rq: any = await ctx.tryCall("orders.customer_requests.list", { status: "open", kind: "return", limit: 100 })
    const returns: any[] = rq?.ok ? rq.data?.requests ?? [] : []
    const q = summarize(await loadFacts(ctx, week.rows), since, Number(ctx.params.first_response_hours))
    const openRows = open?.rows ?? []
    const waiting = openRows.filter((c) => awaitingReply(c)).length
    const escalated = openRows.filter((c) => c.escalated).length
    if (!week.rows.length && !openRows.length && !returns.length) return { decision: { skipped: "no_activity" } }
    const na: L10n = { en: "not available", ar: "غير متاح" }
    const t = (h: number | null): L10n => (h === null ? na : ago(h))
    const oldest = returns.length ? Math.max(...returns.map((r) => (ctx.now.getTime() - ms(r.requested_at)) / DAY)) : 0
    const lines: L10n[] = [
      { en: `This week: ${q.created} new conversations, ${q.resolved} resolved.`, ar: `هذا الأسبوع: ${q.created} محادثات جديدة، ${q.resolved} تم حلها.` },
      { en: `Open now: ${openRows.length}, of which ${waiting} are waiting for your reply and ${escalated} are escalated.`, ar: `المفتوحة الآن: ${openRows.length}، منها ${waiting} تنتظر ردك و${escalated} مصعّدة.` },
      { en: `Middle first-reply time: ${t(q.median_first_response_hours).en}${q.within_target_pct !== null ? ` (${q.within_target_pct}% within target)` : ""}. Middle time to resolve: ${t(q.median_resolution_hours).en}.`, ar: `الزمن الأوسط لأول رد: ${t(q.median_first_response_hours).ar}${q.within_target_pct !== null ? ` (${q.within_target_pct}% ضمن الهدف)` : ""}. الزمن الأوسط للحل: ${t(q.median_resolution_hours).ar}.` },
      { en: q.reopen_pct !== null ? `${q.reopen_pct}% of finished conversations came back.` : "Reopen rate: not enough finished conversations.", ar: q.reopen_pct !== null ? `${q.reopen_pct}% من المحادثات المنتهية عادت.` : "معدل إعادة الفتح: لا توجد محادثات منتهية كافية." },
      { en: returns.length ? `${returns.length} return requests are open, the oldest for ${ago(oldest * 24).en}.` : "No return requests are open.", ar: returns.length ? `${returns.length} طلبات إرجاع مفتوحة، أقدمها منذ ${ago(oldest * 24).ar}.` : "لا توجد طلبات إرجاع مفتوحة." },
    ]
    await ctx.notify({ severity: "info", title: { en: "Weekly support briefing", ar: "الملخص الأسبوعي للدعم" }, body: join(lines), data: { briefing: { kind: "support_weekly", period_days: 7, quality: q, open: openRows.length, waiting, escalated, open_returns: returns.length }, target: { screen: "support.conversations" }, related_specialist: "support" } }, "managers_and_owners", { kind: "briefing", week: ctx.now.toISOString().slice(0, 10) })
    return { decision: { delivered: !ctx.run.dry_run, ...q, open: openRows.length, waiting, escalated, open_returns: returns.length } }
  },
})
