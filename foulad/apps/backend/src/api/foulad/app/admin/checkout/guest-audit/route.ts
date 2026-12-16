import { appRoute } from "../../../_route"
import { guestCheckoutAudit } from "../../../../../../lib/foulad/guest-checkout-audit"

/**
 * GET /sedra/app/admin/checkout/guest-audit — production businesses whose stored guest_checkout setting is still true, ignored
 * under customer authentication v2 (guest checkout is prohibited, owner 2026-12-04) (super admin, read-only). Same data as the capability platform.guest_checkout_audit. `checked` counts production businesses (QA and
 * test businesses excluded); `status` is the business status (active, suspended, ...).
 */
export const GET = appRoute({ superAdmin: true, limit: 30 }, async (req) => guestCheckoutAudit(req.scope))
