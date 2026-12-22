import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { BOOKING_FINANCIAL_STATUSES, emitBookingFinancials } from "../lib/foulad/erp/booking-emit"

/** Core to ERP outbox (SEDRA_ERP_SYNC): a booking that is completed, cancelled or marked no-show owes its financial facts (invoice, fee, refund). Rows are held until ERP confirms the mapping. */
export default async function erpBookingFinancials({ event, container }: SubscriberArgs<{ booking_id: string; to: string }>) {
  if (!(BOOKING_FINANCIAL_STATUSES as readonly string[]).includes(event.data.to)) return
  try {
    await emitBookingFinancials(container, event.data.booking_id, (event as any).metadata?.eventGroupId ?? null)
  } catch (e: any) {
    container.resolve("logger").error(`[erp] booking financials enqueue failed for ${event.data.booking_id}: ${e?.name ?? "Error"}`)
    throw e
  }
}

export const config: SubscriberConfig = { event: "foulad.booking.status_changed", context: { subscriberId: "sedra-erp-booking-financials" } }
