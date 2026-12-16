import { model } from "@medusajs/framework/utils"

/**
 * Insert-only inventory movement record (docs/contracts/core-inventory-movement-and-accounting-setup.md, section A). One row per
 * physical stock change Core observed: a fulfilment, a received return, a manual adjustment or a bulk set. A row is never
 * updated or deleted by code; a correction is a NEW row whose `reverses` names the original (`rev_<movement_id>`).
 *
 * Written only when SEDRA_ERP_INVENTORY_EMITTER is on and the business already has an ERP ledger row (lib/foulad/erp/inventory-movement.ts).
 * Never sent to ERP by this table: delivery rows in the outbox are `held` until ERP confirms the wire names.
 *
 * - `movement_id`: deterministic, unique, at most 96 characters (same pattern as the outbox event ids).
 * - `seq`: monotonic per (tenant, inventory item, location), assigned under a Postgres advisory lock; unique together with them.
 * - `stock_before` / `stock_after`: the level read and written under the lock (adjustments); null when Core only learned of the
 *   change from an event (fulfilment, return). Chain continuity is checked only between rows that carry both.
 * - A source (type, source_ref, inventory item, location) can produce one original movement: a partial unique index.
 */
export const ErpInventoryMovement = model
  .define("foulad_erp_inventory_movement", {
    id: model.id({ prefix: "erpm" }).primaryKey(),
    movement_id: model.text().unique(),
    tenant_id: model.text().index(),
    type: model.enum(["sale", "return", "adjustment", "opening"]),
    reason: model.text(),
    note: model.text().nullable(),
    source_ref: model.text(),
    variant_id: model.text().nullable(),
    sku: model.text().nullable(),
    inventory_item_id: model.text(),
    location_id: model.text(),
    /** Signed, in stock units (never zero). */
    quantity: model.number(),
    stock_before: model.number().nullable(),
    stock_after: model.number().nullable(),
    effective_at: model.dateTime(),
    seq: model.number(),
    /** The movement this one reverses (new row, opposite sign), or null. */
    reverses: model.text().nullable(),
    actor_type: model.enum(["user", "ai", "system"]).default("system"),
    actor_id: model.text().nullable(),
  })
  .indexes([
    { name: "IDX_foulad_erp_inv_movement_chain", on: ["tenant_id", "inventory_item_id", "location_id", "seq"], unique: true, where: "deleted_at IS NULL" },
    { name: "IDX_foulad_erp_inv_movement_source", on: ["tenant_id", "type", "source_ref", "inventory_item_id", "location_id"], unique: true, where: "reverses IS NULL AND deleted_at IS NULL" },
  ])
