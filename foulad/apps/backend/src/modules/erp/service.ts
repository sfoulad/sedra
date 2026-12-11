import { MedusaService } from "@medusajs/framework/utils"
import { ErpBusiness } from "./models/erp-business"
import { ErpDocument } from "./models/erp-document"
import { ErpInboundEvent } from "./models/erp-inbound-event"
import { ErpInventoryMovement } from "./models/erp-inventory-movement"
import { ErpOpeningBalance } from "./models/erp-opening-balance"
import { ErpOutboxEvent } from "./models/erp-outbox-event"

/**
 * The movement table is insert-only and written only by lib/foulad/erp/inventory-movement.ts (advisory lock, sequence, unique
 * indexes). MedusaService generates create, update, delete, soft-delete and restore for every model; none of them may touch it.
 */
const MOVEMENT_BLOCKED = ["createErpInventoryMovements", "updateErpInventoryMovements", "deleteErpInventoryMovements", "softDeleteErpInventoryMovements", "restoreErpInventoryMovements"] as const
export const ERP_MOVEMENT_BLOCKED_METHODS = MOVEMENT_BLOCKED

class ErpModuleService extends MedusaService({ ErpBusiness, ErpOutboxEvent, ErpInboundEvent, ErpDocument, ErpInventoryMovement, ErpOpeningBalance }) {}
for (const name of MOVEMENT_BLOCKED) {
  Object.defineProperty(ErpModuleService.prototype, name, {
    value: async () => { throw new Error("The inventory movement table is insert-only: use recordMovement (lib/foulad/erp/inventory-movement.ts)") },
    writable: false, configurable: false,
  })
}

export default ErpModuleService
