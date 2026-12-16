import { model } from "@medusajs/framework/utils"

/** Append-only audit of a campaign's lifecycle (never updated or deleted). */
export const CampaignEvent = model.define("foulad_campaign_event", {
  id: model.id({ prefix: "campev" }).primaryKey(),
  tenant_id: model.text().index(),
  campaign_id: model.text().index(),
  from_state: model.text().nullable(),
  to_state: model.text(),
  revision: model.number(),
  actor_type: model.text(),
  actor_id: model.text(),
  channel: model.text(),
  reason: model.text().nullable(),
  details: model.json().nullable(),
  at: model.dateTime(),
})
