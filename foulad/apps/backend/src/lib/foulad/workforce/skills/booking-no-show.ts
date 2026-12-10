import { defineSkill } from "../engine"
import { adviceNotice, adviceRecommendation, fact, type Advice } from "../advice"
import { dayMs, followupTask } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): repeated no-shows. A registered customer with several no-shows in the last 90 days opens one episode: the
 * merchant gets a prepared note on the customer record (customers.notes.update, appending to what is already there) and
 * a recommendation to ask for a deposit. Guests have no identity to follow across bookings, so they are not counted.
 * Nothing is sent to the customer.
 */
export default defineSkill({
  key: "sales.booking_no_show",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Repeated no-shows", ar: "تكرار عدم الحضور" },
  description: {
    en: "Tells you once when a registered customer keeps missing appointments, with a prepared note for their record and a recommendation to ask for a deposit.",
    ar: "يبلّغك مرة عندما يتكرر غياب عميل مسجّل عن المواعيد، مع ملاحظة جاهزة لسجله وتوصية بطلب عربون.",
  },
  triggers_text: { en: "When a booking is marked no-show, and every 6 hours.", ar: "عند تعليم حجز كعدم حضور، وكل 6 ساعات." },
  covers: ["sales.booking_no_show@1"],
  params: { repeat_threshold: { type: "integer", min: 2, max: 10, default: 2, label: { en: "Flag from", ar: "التنبيه من" }, help: { en: "No-shows by the same customer in 90 days.", ar: "حالات عدم حضور للعميل نفسه خلال 90 يومًا." } } },
  capabilities: ["bookings.list", "customers.get", "memory.recommendations.propose"],
  events: ["foulad.booking.status_changed"],
  schedule: { every_minutes: 360 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const recent: any = await ctx.tryCall("bookings.list", { from: new Date(ctx.now.getTime() - 14 * dayMs).toISOString(), to: ctx.now.toISOString(), status: ["no_show"], limit: 100 })
    if (!recent.ok) return { breaches: [], decision: { available: false } }
    const ids = [...new Set<string>((recent.data?.bookings ?? []).map((b: any) => b.customer?.customer_id).filter(Boolean))].slice(0, 15)
    const breaches: Breach[] = []
    for (const cid of ids) {
      const all: any = await ctx.tryCall("bookings.list", { customer_id: cid, status: ["no_show"], limit: 50 })
      const n = (all.data?.bookings ?? []).filter((b: any) => new Date(b.starts_at).getTime() > ctx.now.getTime() - 90 * dayMs).length
      if (n < Number(ctx.params.repeat_threshold)) continue
      const cust: any = await ctx.tryCall("customers.get", { customer_id: cid })
      const existing = String(cust.ok ? cust.data?.relationship?.notes ?? "" : "")
      const line = `${ctx.now.toISOString().slice(0, 10)}: ${n} no-shows in 90 days (noted by Sara).`
      const notes = existing ? `${existing}\n${line}` : line
      const advice: Advice = {
        what: fill({ en: "A customer has missed {n} appointments in the last 90 days.", ar: "غاب عميل عن {n} مواعيد خلال آخر 90 يومًا." }, { n }),
        why: { en: "Each missed appointment is a slot you could not sell to anyone else.", ar: "كل موعد فائت هو فترة لم تستطع بيعها لغيره." },
        recommend: { en: "Note it on the customer's record and ask for a deposit on their next booking.", ar: "دوّن ذلك في سجل العميل واطلب عربونًا عند حجزه القادم." },
        specialist: "sales", action: { en: "Open the customer.", ar: "افتح العميل." }, target: { screen: "customers.detail", id: cid },
        supporting: [fact("No-shows in 90 days", "عدم حضور خلال 90 يومًا", n)],
        prepared: notes.length <= 2000 ? [{ id: "note_no_shows", label: { en: "Add a note to the customer's record", ar: "إضافة ملاحظة إلى سجل العميل" }, preview: { en: `The note "${line}" is added to the customer's record, after the existing notes.`, ar: `تُضاف الملاحظة "${line}" إلى سجل العميل بعد الملاحظات الحالية.` }, capability: "customers.notes.update", input: { customer_id: cid, notes }, requires_approval: false, target: { screen: "customers.detail", id: cid } }]
          : [followupTask({ id: "review_customer", now: ctx.now, label: { en: "A task to review this customer's bookings", ar: "مهمة لمراجعة حجوزات هذا العميل" }, title: "Review repeated no-shows", detail: `Customer ${cid} has ${n} no-shows in 90 days; their notes are full, so add the point by hand.`, target: { screen: "customers.detail", id: cid } })],
      }
      breaches.push({ subject_key: `no_show_repeat:${cid}`, subject_type: "customer", subject_id: cid, severity: "info", data: { label: "Repeated no-shows", advice, count: n } })
    }
    return { breaches, decision: { recent_no_shows: recent.data?.count ?? 0, customers_checked: ids.length, flagged: breaches.length } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A customer keeps missing appointments", ar: "عميل يتكرر غيابه عن المواعيد" }, many: (n) => ({ en: `${n} customers keep missing appointments`, ar: `${n} عملاء يتكرر غيابهم عن المواعيد` }) }, eps, "info")
  },
  recommend: (_ctx, e) => (e.data?.advice ? adviceRecommendation("operations", e.data.advice, [{ source: "bookings.list", summary: `${e.data.count} no-shows by the same customer in 90 days` }]) : null),
})
