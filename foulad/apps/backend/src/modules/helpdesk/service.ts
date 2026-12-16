import { MedusaService } from "@medusajs/framework/utils"
import { HelpdeskConversation } from "./models/conversation"
import { HelpdeskMessage } from "./models/message"
import { HelpdeskAttachment } from "./models/attachment"
import { HelpdeskReadState } from "./models/read-state"

class HelpdeskModuleService extends MedusaService({ HelpdeskConversation, HelpdeskMessage, HelpdeskAttachment, HelpdeskReadState }) {}

export default HelpdeskModuleService
