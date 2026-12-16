import { model } from "@medusajs/framework/utils"

/**
 * A reservation. starts_at/ends_at = the service itself; block_* adds preparation, cleanup and buffer and is
 * what occupies staff and resources (see BookingAllocation). All instants are UTC.
 */
export const Booking = model.define("foulad_booking", {
  id: model.id({ prefix: "bkg" }).primaryKey(),
  tenant_id: model.text().index(),
  reference: model.text().unique(),
  location_id: model.text().index(),
  service_id: model.text().index(),
  staff_id: model.text().index().nullable(),
  resource_ids: model.json().nullable(),
  customer_id: model.text().index().nullable(),
  guest: model.json().nullable(),
  starts_at: model.dateTime().index(),
  ends_at: model.dateTime(),
  block_starts_at: model.dateTime(),
  block_ends_at: model.dateTime(),
  status: model.enum(["hold", "pending_confirmation", "confirmed", "checked_in", "in_progress", "completed", "cancelled", "rescheduled", "no_show", "expired"]).default("hold"),
  hold_expires_at: model.dateTime().nullable(),
  price: model.bigNumber(),
  currency_code: model.text(),
  deposit_amount: model.bigNumber(),
  paid_amount: model.bigNumber(),
  payment_mode: model.enum(["free", "pay_at_location", "deposit", "full"]),
  payment_status: model.enum(["not_required", "unpaid", "awaiting_payment", "deposit_paid", "paid", "partially_refunded", "refunded"]).default("unpaid"),
  payment_collection_id: model.text().nullable(),
  channel: model.text().default("app"),
  customer_note: model.text().nullable(),
  internal_notes: model.json().nullable(),
  policy_snapshot: model.json().nullable(),
  rescheduled_from_id: model.text().nullable(),
  rescheduled_to_id: model.text().nullable(),
  cancellation: model.json().nullable(),
  idempotency_key: model.text().nullable(),
  created_by: model.text().nullable(),
}).indexes([
  { on: ["tenant_id", "idempotency_key"], unique: true, where: "idempotency_key IS NOT NULL AND deleted_at IS NULL" },
  // Hold expiry job (expireHolds): only live holds, so the index stays small whatever the booking history.
  { on: ["hold_expires_at"], where: "status = 'hold' AND deleted_at IS NULL" },
])
