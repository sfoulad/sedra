import { route } from "../../../_lib"
import { createRecoveryProof } from "../../../../../../lib/foulad/account-recovery"

/**
 * POST /sedra/customer/account/email-recovery/proof — step 1 of support-led email recovery (ADR 0017). The shopper is
 * signed in NOW (within 10 minutes) with a method that proves the contested address; returns a one-time proof code
 * (15 minutes) to give to Sedra support. 403 proof_method_required / recent_auth_required; 409 nothing_to_recover.
 */
export const POST = route({ limit: 5, stepUp: "never" }, async (req, _b, id) => createRecoveryProof(req.scope, id!, (req as any).auth_context, req.headers.authorization))
