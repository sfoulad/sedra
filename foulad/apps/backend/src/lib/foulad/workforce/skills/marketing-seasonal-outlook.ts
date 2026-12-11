import { defineSkill } from "../engine"
import { APPROXIMATE_NOTE, isApproximate, momentOf } from "../marketing-moments"
import { join } from "../text"
import type { L10n } from "../types"

/**
 * Noor: a monthly look ahead at the seasonal moments of the next 90 days (national days, Ramadan, Eid, shopping seasons) from the
 * Commerce Calendar, so the business plans before the lead window opens. Hijri dates are labelled approximate. Silent when there is none.
 */
export default defineSkill({
  key: "marketing.seasonal_outlook",
  version: "1.0.0",
  specialist: "marketing",
  kind: "scheduled",
  title: { en: "Seasonal outlook", ar: "نظرة على المواسم القادمة" },
  description: {
    en: "Once a month, lists the seasonal moments of the next three months with their dates (Hijri dates marked approximate) so you can plan ahead.",
    ar: "مرة شهريًا، يسرد المناسبات الموسمية في الأشهر الثلاثة القادمة مع تواريخها (التواريخ الهجرية مشار إليها كتقريبية) لتخطط مسبقًا.",
  },
  triggers_text: { en: "Once a month, on the chosen day, at the chosen time.", ar: "مرة شهريًا في اليوم والوقت المختارين." },
  covers: ["marketing.seasonal_outlook@1"],
  params: {
    time_of_day: { type: "time_of_day", default: "09:30", label: { en: "Delivery time", ar: "وقت الإرسال" }, help: { en: "In the business's time zone.", ar: "بتوقيت النشاط." } },
    day_of_month: { type: "integer", min: 1, max: 28, default: 1, label: { en: "Day of the month", ar: "يوم الشهر" }, help: { en: "The outlook is sent on this day.", ar: "يُرسل على هذا اليوم." } },
  },
  capabilities: ["calendar.upcoming"],
  events: [],
  schedule: { daily_at_param: "time_of_day" },
  async run(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    if (Number(today.slice(8, 10)) !== Number(ctx.params.day_of_month)) return { decision: { skipped: "not_the_day" } }
    const to = new Date(ctx.now.getTime() + 90 * 864e5).toISOString().slice(0, 10)
    const up: any = await ctx.tryCall("calendar.upcoming", { from: today, to })
    if (!up.ok) return { decision: { skipped: "calendar_unavailable" } }
    const items = (up.data?.items ?? []).filter((i: any) => momentOf(i.event_key) && i.status !== "cancelled" && i.days_until >= 0).slice(0, 6)
    if (!items.length) return { decision: { skipped: "no_moments" } }
    let approx = false
    const lines: L10n[] = items.map((i: any) => {
      const a = isApproximate(i); approx = approx || a
      const range = i.starts_on === i.ends_on ? i.starts_on : `${i.starts_on} - ${i.ends_on}`
      return { en: `${i.name?.en ?? i.event_key}: ${range}${a ? " (approximate)" : ""}, in ${i.days_until} days.`, ar: `${i.name?.ar ?? i.event_key}: ${range}${a ? " (تقريبي)" : ""}، بعد ${i.days_until} يومًا.` }
    })
    if (approx) lines.push(APPROXIMATE_NOTE)
    await ctx.notify({ severity: "info", title: { en: "Seasonal moments ahead", ar: "مناسبات موسمية قادمة" }, body: join(lines), data: { target: { screen: "campaigns.list" }, related_specialist: "marketing", moments: items.map((i: any) => ({ key: i.event_key, name: i.name, starts_on: i.starts_on, ends_on: i.ends_on, days_until: i.days_until, approximate: isApproximate(i) })) } }, "managers_and_owners", { kind: "scheduled" })
    return { decision: { delivered: !ctx.run.dry_run, moments: items.length } }
  },
})
