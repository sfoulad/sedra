import { defineSkill } from "../engine"
import { adviceNotice, fact, type Advice } from "../advice"
import { followupTask, localTime } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): appointments the existing staff reminder cannot reach. The reminder job (sedra-booking-reminders) keeps
 * messaging the assigned staff member an hour before each appointment; it does nothing when nobody is assigned or the
 * appointment is still waiting for confirmation. This skill covers exactly those, for the managers, so it never repeats a
 * reminder the job already sends. Reads only.
 */
export default defineSkill({
  key: "sales.booking_reminders",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Appointments needing attention", ar: "مواعيد تحتاج انتباهًا" },
  description: {
    en: "Tells the managers once about an appointment in the next day that has no staff member assigned or is still waiting for confirmation. Staff keep receiving their own reminders from the existing reminder job.",
    ar: "يبلّغ المديرين مرة عن موعد خلال اليوم القادم بلا موظف معيّن أو ما زال بانتظار التأكيد. يواصل الموظفون تلقي تذكيراتهم من وظيفة التذكير الحالية.",
  },
  triggers_text: { en: "When a booking changes, and every 2 hours.", ar: "عند تغيّر حجز، وكل ساعتين." },
  covers: ["sales.booking_reminders@1"],
  params: { look_ahead_hours: { type: "hours", min: 2, max: 72, default: 24, label: { en: "Look ahead", ar: "النظر إلى الأمام" }, help: { en: "Appointments starting within this time are checked.", ar: "تُفحص المواعيد التي تبدأ خلال هذه المدة." } } },
  capabilities: ["bookings.list", "memory.assignments.save"],
  events: ["foulad.booking.status_changed"],
  schedule: { every_minutes: 120 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const r: any = await ctx.tryCall("bookings.list", { from: ctx.now.toISOString(), to: new Date(ctx.now.getTime() + Number(ctx.params.look_ahead_hours) * 36e5).toISOString(), status: ["pending_confirmation", "confirmed"], limit: 100 })
    if (!r.ok) return { breaches: [], decision: { available: false } }
    const breaches: Breach[] = []
    for (const b of r.data?.bookings ?? []) {
      const when = localTime(b.starts_at, ctx.tenant.timezone)
      const unconfirmed = b.status === "pending_confirmation", unstaffed = !b.staff_id
      if (!unconfirmed && !unstaffed) continue
      const what = unconfirmed
        ? fill({ en: "Appointment {r} on {w} is still waiting for confirmation.", ar: "الموعد {r} في {w} ما زال بانتظار التأكيد." }, { r: b.reference, w: when })
        : fill({ en: "Appointment {r} on {w} has no staff member assigned.", ar: "الموعد {r} في {w} بلا موظف معيّن." }, { r: b.reference, w: when })
      const advice: Advice = {
        what, why: { en: "The staff reminder cannot reach anyone, and the customer may arrive to find nobody ready.", ar: "تذكير الموظفين لا يصل لأحد وقد يصل العميل ولا أحد جاهز." },
        recommend: unconfirmed ? { en: "Confirm the appointment or tell the customer it cannot go ahead.", ar: "أكّد الموعد أو أبلغ العميل أنه لا يمكن إتمامه." } : { en: "Assign a staff member to the appointment.", ar: "عيّن موظفًا للموعد." },
        specialist: "sales", action: { en: "Open the appointment.", ar: "افتح الموعد." }, target: { screen: "bookings.detail", id: b.id },
        supporting: [fact("Appointment", "الموعد", b.reference), fact("Starts", "يبدأ", when), fact("Status", "الحالة", b.status)],
        prepared: [followupTask({ id: unconfirmed ? "confirm_booking" : "assign_staff", now: ctx.now, label: unconfirmed ? { en: "A task to confirm this appointment", ar: "مهمة لتأكيد هذا الموعد" } : { en: "A task to assign staff to this appointment", ar: "مهمة لتعيين موظف لهذا الموعد" }, title: `${unconfirmed ? "Confirm" : "Assign staff to"} appointment ${b.reference}`, detail: `Appointment ${b.reference} starts ${when}. ${unconfirmed ? "It is not confirmed yet." : "Nobody is assigned."}`, priority: "high", dueInDays: 1, target: { screen: "bookings.detail", id: b.id } })],
      }
      breaches.push({ subject_key: `booking_attention:${b.id}`, subject_type: "booking", subject_id: b.id, severity: "warning", data: { label: b.reference, advice } })
    }
    return { breaches: breaches.slice(0, 25), decision: { upcoming: r.data?.count ?? 0, flagged: breaches.length } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "An appointment needs attention", ar: "موعد يحتاج انتباهًا" }, many: (n) => ({ en: `${n} appointments need attention`, ar: `${n} مواعيد تحتاج انتباهًا` }) }, eps)
  },
})
