import { appRoute } from "../../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { registrationHistoryOf } from "../../../../../../../lib/foulad/tax-registration"

/**
 * GET …/vat/history — the business's VAT registration history, oldest first (manager or owner; the registration
 * number is included, so viewers do not see it here). Each entry: id, jurisdiction, registered, number, effective_from,
 * effective_to, recorded_at, recorded_by, source ("history", or "current_record" when changes were recorded before
 * history existed). Same data as the tax.registration.get capability.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "manager")
  assertNotVendorSeat(ctx!.actor, t.id)
  return { history: registrationHistoryOf(t) }
})
