import { model } from "@medusajs/framework/utils"

/** A business's calendar preferences. Without a row: the business country, then the rest of the GCC. */
export const CalendarPreference = model.define("foulad_calendar_preference", {
  id: model.id({ prefix: "calpref" }).primaryKey(),
  tenant_id: model.text().unique(),
  countries: model.json(),
  hidden_event_keys: model.json(),
  lead_days: model.number().nullable(),
  /** Highest discount a campaign proposal may suggest; null or 0 = no offer is ever proposed. */
  max_discount_pct: model.number().nullable(),
  updated_by: model.text().nullable(),
})
