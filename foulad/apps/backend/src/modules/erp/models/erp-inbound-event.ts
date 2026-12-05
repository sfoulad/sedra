import { model } from "@medusajs/framework/utils"

/**
 * ERP to Core event journal (contract erp-core-v1, "ERP-to-Core event feed"). Core pulls the feed through the private,
 * signed gateway; the ERP never calls Core. One row per business and ERP `event_id` (`erp:<kind>:<document>:v1`, never changes), so a
 * replayed page never adds a row. A cancellation in ERPNext arrives as `<kind>.cancelled` (entity_version 2, `...:v2`); an
 * amendment arrives as a new document with `data.amended_from`.
 *
 * Status: applied (newer than anything Core holds for that entity) | ignored_stale (an entity version Core already holds
 * or has passed; kept for the trail, contract rule "ignore"). ERP owns these documents: Core stores them read-only and
 * never edits them; corrections arrive as a newer version. `data` is the ERP document summary (may hold a customer's
 * display name), so it is never logged. Rows are unique by (tenant_id, event_id): ERP event ids are per site.
 */
export const ErpInboundEvent = model
  .define("foulad_erp_inbound", {
    id: model.id({ prefix: "erpi" }).primaryKey(),
    /** Unique per business, never globally: each ERP site names its own documents, so two businesses can share an id. */
    event_id: model.text(),
    tenant_id: model.text().index(),
    erp_business_id: model.text(),
    type: model.enum(["invoice.issued", "credit_note.issued", "depreciation.posted", "invoice.cancelled", "credit_note.cancelled", "depreciation.cancelled"]),
    entity_type: model.text(),
    entity_id: model.text(),
    entity_version: model.number(),
    correlation_id: model.text().nullable(),
    causation_id: model.text().nullable(),
    erp_actor_id: model.text().nullable(),
    erp_timestamp: model.dateTime(),
    data: model.json(),
    status: model.enum(["applied", "ignored_stale"]).default("applied"),
    /** Inbound reconciliation (ERP `reconcile` with feed ids): matched | mismatch | erp_missing; null until checked. */
    reconcile_status: model.enum(["matched", "mismatch", "erp_missing"]).nullable(),
    reconciled_at: model.dateTime().nullable(),
  })
  .indexes([
    { name: "IDX_foulad_erp_inbound_tenant_event_unique", on: ["tenant_id", "event_id"], unique: true, where: "deleted_at IS NULL" },
    { name: "IDX_foulad_erp_inbound_entity", on: ["tenant_id", "entity_type", "entity_id"], where: "deleted_at IS NULL" },
  ])
