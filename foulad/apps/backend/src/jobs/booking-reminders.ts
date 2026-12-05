import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { notifyUsers } from "../lib/foulad/push"
import { BOOKING_MODULE } from "../modules/booking"

/**
 * Staff reminders ~60 minutes before an appointment (push + inbox), sent once per booking.
 * Customer reminders need an email/SMS provider, which is not configured (no paid service is added).
 */
async function bookingReminders(container: MedusaContainer) {
  await withHeartbeat(container, "booking-reminders", async () => {
    const knex: any = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const rows = (await knex.raw(
      `select b.id, b.tenant_id, b.reference, b.starts_at, s.user_id, s.display_name
         from foulad_booking b join foulad_booking_staff s on s.id = b.staff_id
        where b.status = 'confirmed' and b.deleted_at is null and s.user_id is not null
          and b.starts_at between now() + interval '45 minutes' and now() + interval '75 minutes'
          and not exists (select 1 from foulad_booking_event e where e.booking_id = b.id and e.type = 'reminder_sent')
        limit 200`)).rows
    const svc: any = container.resolve(BOOKING_MODULE)
    for (const r of rows) {
      await notifyUsers(container, [r.user_id], { title: "Upcoming appointment", body: `${r.reference} starts at ${new Date(r.starts_at).toISOString().slice(11, 16)} UTC`, data: { type: "booking", booking_id: r.id, tenant_id: r.tenant_id } })
      await svc.createBookingEvents({ tenant_id: r.tenant_id, booking_id: r.id, type: "reminder_sent", actor: "system:reminders", data: { to: "staff" } })
    }
    return { reminded: rows.length }
  })
}

export default scheduledJob(bookingReminders)

export const config = { name: "sedra-booking-reminders", schedule: "*/5 * * * *" }
