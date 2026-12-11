import { MedusaService } from "@medusajs/framework/utils"
import { ErpBusiness } from "./models/erp-business"
import { ErpDocument } from "./models/erp-document"
import { ErpInboundEvent } from "./models/erp-inbound-event"
import { ErpInventoryMovement } from "./models/erp-inventory-movement"
import { ErpOpeningBalance } from "./models/erp-opening-balance"
import { ErpOutboxEvent } from "./models/erp-outbox-event"

class ErpModuleService extends MedusaService({ ErpBusiness, ErpOutboxEvent, ErpInboundEvent, ErpDocument, ErpInventoryMovement, ErpOpeningBalance }) {}

export default ErpModuleService
