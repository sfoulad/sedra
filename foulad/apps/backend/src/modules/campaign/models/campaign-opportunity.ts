import { model } from "@medusajs/framework/utils"

/**
 * A campaign opportunity (D6): the marketing specialist's deterministic proposal for one upcoming calendar occurrence,
 * built only from the business's own data (stock, sales, preferences, website status) and a curated pack. One per
 * business and occurrence. States: open → dismissed | converted (to a DRAFT campaign) | expired (the event ended).
 * Nothing here publishes, discounts or messages customers. notified_open_at and notified_d1_at make the two
 * notifications (at creation, and the day before at 10:00 business time) exactly-once across workers.
 */
export const CampaignOpportunity = model.define("foulad_campaign_opportunity", {
  id: model.id({ prefix: "campopp" }).primaryKey(),
  tenant_id: model.text().index(),
  occurrence_id: model.text(),
  event_key: model.text(),
  country: model.text(),
  /** Permanent specialist key (never a display name). */
  specialist: model.text().default("marketing"),
  status: model.enum(["open", "dismissed", "converted", "expired"]).default("open"),
  priority: model.enum(["high", "medium", "low"]).default("medium"),
  starts_at: model.dateTime(),
  ends_at: model.dateTime(),
  timezone: model.text(),
  /** [{ id, source, summary, data, as_of }]: every proposal line cites one or more of these ids. */
  evidence: model.json(),
  /** { event, window, objective, lines[], products[], offer, pack, theme, overlay, priority }. */
  proposal: model.json(),
  campaign_id: model.text().nullable(),
  decided_by: model.text().nullable(),
  decided_at: model.dateTime().nullable(),
  dismiss_reason: model.text().nullable(),
  notified_open_at: model.dateTime().nullable(),
  notified_d1_at: model.dateTime().nullable(),
}).indexes([
  { on: ["tenant_id", "occurrence_id"], unique: true, where: "deleted_at IS NULL" },
  { on: ["status", "starts_at"], where: "deleted_at IS NULL" },
])
