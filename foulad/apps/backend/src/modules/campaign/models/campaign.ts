import { model } from "@medusajs/framework/utils"

/**
 * A storefront campaign: a light overlay (announcement, accent, compact banner, featured products) shown only inside
 * [starts_at, ends_at). It lives outside the website configuration, so the merchant's draft, published website and
 * versions are never written. States: draft → pending_approval → scheduled → active → expired; scheduled|active →
 * cancelled; scheduled → failed → scheduled (a person retries). Every change writes a foulad_campaign_event row.
 */
export const Campaign = model.define("foulad_campaign", {
  id: model.id({ prefix: "camp" }).primaryKey(),
  tenant_id: model.text().index(),
  revision: model.number().default(1),
  title: model.text(),
  pack_id: model.text().nullable(),
  pack_version: model.number().nullable(),
  occurrence_id: model.text().nullable(),
  overlay: model.json(),
  starts_at: model.dateTime(),
  ends_at: model.dateTime(),
  timezone: model.text(),
  state: model.enum(["draft", "pending_approval", "scheduled", "active", "expired", "cancelled", "failed"]).default("draft"),
  /** sha256 of the approved snapshot (overlay, window, pack); the scheduler refuses to run anything else. */
  snapshot_hash: model.text().nullable(),
  approval_id: model.text().nullable(),
  approved_by: model.text().nullable(),
  approved_at: model.dateTime().nullable(),
  /** { reason, attempts, last_attempt_at } while activation is being retried, and after it failed. */
  failure: model.json().nullable(),
  activated_at: model.dateTime().nullable(),
  ended_at: model.dateTime().nullable(),
  preview_token_hash: model.text().nullable(),
  preview_expires_at: model.dateTime().nullable(),
  created_by: model.text().nullable(),
}).indexes([{ on: ["state", "starts_at"], where: "deleted_at IS NULL" }, { on: ["tenant_id", "state"], where: "deleted_at IS NULL" }])
