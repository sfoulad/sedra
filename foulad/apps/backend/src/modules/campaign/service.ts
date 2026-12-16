import { MedusaService } from "@medusajs/framework/utils"
import { Campaign } from "./models/campaign"
import { CampaignEvent } from "./models/campaign-event"
import { CampaignOpportunity } from "./models/campaign-opportunity"

class CampaignModuleService extends MedusaService({ Campaign, CampaignEvent, CampaignOpportunity }) {}

export default CampaignModuleService
