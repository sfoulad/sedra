import { MedusaService } from "@medusajs/framework/utils"
import { BusinessModule } from "./models/business-module"
import { Plan } from "./models/plan"
import { EntitlementOverride } from "./models/entitlement-override"
import { BusinessProfile } from "./models/business-profile"
import { BusinessContactVerification } from "./models/business-contact-verification"

class BusinessModuleService extends MedusaService({ BusinessModule, Plan, EntitlementOverride, BusinessProfile, BusinessContactVerification }) {}

export default BusinessModuleService
