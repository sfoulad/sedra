import { model } from "@medusajs/framework/utils"

/**
 * One dated occurrence of an event in one country (computed for 18 months ahead). Dates are local calendar days
 * (YYYY-MM-DD, ends_on inclusive) in `timezone`. Hijri dates are computed locally with ICU Umm al-Qura and stay
 * tentative until a platform administrator confirms them; a confirmed or cancelled row is never recomputed.
 */
export const CalendarOccurrence = model.define("foulad_calendar_occurrence", {
  id: model.id({ prefix: "calocc" }).primaryKey(),
  tenant_id: model.text().nullable(),
  event_key: model.text(),
  country: model.text(),
  year: model.number(),
  starts_on: model.text(),
  ends_on: model.text(),
  timezone: model.text(),
  status: model.enum(["confirmed", "tentative", "cancelled"]).default("tentative"),
  confidence: model.enum(["fixed", "rule", "computed", "approximate", "merchant"]).default("fixed"),
  confirmed_by: model.text().nullable(),
  confirmed_at: model.dateTime().nullable(),
}).indexes([
  { on: ["event_key", "country", "year"], unique: true, where: "tenant_id IS NULL AND deleted_at IS NULL" },
  { on: ["tenant_id", "event_key", "country", "year"], unique: true, where: "tenant_id IS NOT NULL AND deleted_at IS NULL" },
  { on: ["starts_on"], where: "deleted_at IS NULL" },
])
