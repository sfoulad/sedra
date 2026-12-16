import { tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { appRoute } from "../../../../_route"
import { contactVerificationFor } from "../../../../../../../lib/foulad/business-contact-otp"

/**
 * GET /sedra/app/businesses/:tenant/profile/contact-verification — verified state of the business phone and email
 * (phone_verified_at, phone_verified_value, email_verified_at, email_verified_value, per-channel pending state).
 * Team members. The same object is on the business profile as `contact_verification` (business.profile.get).
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  // Central business guard first (membership and role); the library checks again.
  await tenantFor(req.scope, ctx!.actor, String(req.params.tenant), "viewer")
  return contactVerificationFor(req.scope, ctx!.actor, String(req.params.tenant))
})
