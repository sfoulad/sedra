import { MedusaService } from "@medusajs/framework/utils"
import { MemoryEntry } from "./models/memory-entry"
import { BusinessObjective } from "./models/objective"
import { BusinessDecision } from "./models/decision"
import { BusinessActivity } from "./models/activity"
import { BusinessPolicy } from "./models/policy"
import { BusinessPlan } from "./models/plan"
import { BusinessAssignment } from "./models/assignment"
import { BusinessRecommendation } from "./models/recommendation"
import { BusinessReview } from "./models/review"
import { WorkspaceSettings } from "./models/settings"

class BusinessMemoryModuleService extends MedusaService({
  MemoryEntry, BusinessObjective, BusinessDecision, BusinessActivity, BusinessPolicy, BusinessPlan, BusinessAssignment, BusinessRecommendation, BusinessReview, WorkspaceSettings,
}) {}

export default BusinessMemoryModuleService
