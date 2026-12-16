import { z } from "zod"
import { clientIp } from "../../../../../../lib/foulad/client-ip"
import { route } from "../../../_lib"
import { startClaimEmailCode } from "../../../../../../lib/foulad/customer-claim"

/**
 * POST /sedra/customer/account/claim/email-code { email, locale? } (D15, ADR 0019; flag on only, else 403
 * claim_not_available). Mails a one-time code to an earlier account's address, the proof of that account for the claim.
 * The answer is the same whether or not an account exists. Needs a signed-in session (the new method).
 */
export const POST = route({ limit: 5, stepUp: "history", body: z.object({ email: z.string().min(3).max(254), locale: z.enum(["en", "ar"]).optional() }).strict() }, async (req, b) =>
  startClaimEmailCode(req.scope, b.email, b.locale ?? "en", clientIp(req as any)))
