import { model } from "@medusajs/framework/utils"

/**
 * A commercial or cultural event. Sedra's dataset rows (tenant_id null) are synced from
 * lib/foulad/calendar/events.v1.json; a business's own events carry its tenant_id and are visible only to it.
 * recurrence: { type: "gregorian_fixed", month, day, duration_days } | { type: "nth_weekday", month, weekday, n,
 * offset_days, duration_days } | { type: "hijri", month, day, duration_days | until } | { type: "once", starts_on, ends_on }.
 */
export const CalendarEvent = model.define("foulad_calendar_event", {
  id: model.id({ prefix: "calev" }).primaryKey(),
  tenant_id: model.text().nullable(),
  key: model.text(),
  source: model.enum(["dataset", "merchant"]).default("dataset"),
  dataset_version: model.number().default(0),
  kind: model.text(),
  name: model.json(),
  countries: model.json(),
  industries: model.json(),
  recurrence: model.json(),
  tier: model.number().default(3),
  lead_days: model.number().default(21),
  suggested_packs: model.json(),
  /** Dates are only an estimate until a platform administrator confirms them (Hijri, ministry calendars). */
  tentative: model.boolean().default(false),
}).indexes([
  { on: ["key"], unique: true, where: "tenant_id IS NULL AND deleted_at IS NULL" },
  { on: ["tenant_id", "key"], unique: true, where: "tenant_id IS NOT NULL AND deleted_at IS NULL" },
])
