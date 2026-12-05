import { MedusaService } from "@medusajs/framework/utils"
import { ErpBusiness } from "./models/erp-business"
import { ErpInboundEvent } from "./models/erp-inbound-event"
import { ErpOutboxEvent } from "./models/erp-outbox-event"

class ErpModuleService extends MedusaService({ ErpBusiness, ErpOutboxEvent, ErpInboundEvent }) {}

export default ErpModuleService
