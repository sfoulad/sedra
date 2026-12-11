import type { ExecArgs } from "@medusajs/framework/types"
import { reconcileMovements } from "../lib/foulad/erp/inventory-movement"

/**
 * Explicit, never scheduled: per-variant control of one business's inventory movements (missing, duplicated, misordered), counts only.
 * Dry run by default; apply records the missing fulfilment movements and held outbox rows (never edits or deletes a movement) and needs
 * the flag on.
 *
 *   RECONCILE_TENANT_ID=ten_... npx medusa exec ./src/scripts/reconcile-inventory-movements.ts                                 (dry run)
 *   SEDRA_ERP_INVENTORY_EMITTER=1 RECONCILE_TENANT_ID=ten_... RECONCILE_APPLY=1 npx medusa exec ./src/scripts/reconcile-inventory-movements.ts
 *
 * Do not run it until the emitter is approved to be enabled (docs/contracts/core-inventory-movement-and-accounting-setup.md).
 */
export default async function reconcileInventoryMovements({ container }: ExecArgs) {
  const tenantId = process.env.RECONCILE_TENANT_ID
  if (!tenantId) throw new Error("RECONCILE_TENANT_ID is required")
  const r = await reconcileMovements(container, { tenantId, dryRun: !/^(1|true|yes)$/i.test(process.env.RECONCILE_APPLY ?? "") })
  console.log(JSON.stringify(r))
}
