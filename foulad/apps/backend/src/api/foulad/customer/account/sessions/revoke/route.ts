import { z } from "zod"
import { route } from "../../../_lib"
import { revokeCustomerSessions } from "../../../../../../lib/foulad/customer-auth"

/**
 * POST /sedra/customer/account/sessions/revoke (customer bearer; store key optional, as the rest of the account API) - sign out
 * everywhere. Every token this customer holds stops working on every Sedra store, custom domains included, and at sedra.one: later
 * requests, refreshes and store handoffs are refused 401 details.reason "session_revoked" (assertCustomerTokenCurrent). Only the
 * signed-in customer's own sessions are touched: the customer comes from the verified token, never from the body. Any session type may
 * sign out (a phone session too), so it carries no step-up gate. A token that is already revoked is refused by the central guard.
 * Response: { revoked: true, valid_after: <unix seconds>, identities: <number of sign-in identities marked> }.
 */
export const POST = route({ limit: 30, body: z.object({}).strict() }, async (req, _b, id) => revokeCustomerSessions(req.scope, id!))
