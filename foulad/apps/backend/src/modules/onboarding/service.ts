import { MedusaService } from "@medusajs/framework/utils"
import { PhoneVerification } from "./models/phone-verification"
import { OnboardingApplication } from "./models/onboarding-application"
import { BusinessVerification } from "./models/business-verification"
import { VerificationEvent } from "./models/verification-event"
import { VerificationDocument } from "./models/verification-document"
import { RegistryLookup } from "./models/registry-lookup"
import { OnboardingSetting, OnboardingSettingRevision } from "./models/onboarding-setting"
import { RegistrationInvitation } from "./models/registration-invitation"
import { SmsCounter } from "./models/sms-counter"

class OnboardingModuleService extends MedusaService({
  PhoneVerification, OnboardingApplication, BusinessVerification, VerificationEvent, VerificationDocument, RegistryLookup, OnboardingSetting, OnboardingSettingRevision, RegistrationInvitation, SmsCounter,
}) {}

export default OnboardingModuleService
