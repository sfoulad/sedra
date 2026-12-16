import { z } from "zod"
import { clientIp } from "../../../../../../lib/foulad/client-ip"
import { route } from "../../../_lib"
import { claimEarlierAccount } from "../../../../../../lib/foulad/customer-claim"

/**
 * POST /sedra/customer/account/claim/earlier (D15, ADR 0019; flag on only, else 403 claim_not_available).
 * Body: { email, password } or { email, code } (the code from claim/email-code). Needs a signed-in session of the new
 * method within the last 10 minutes: the proof of both identities. Joins the new session's account to the earlier
 * account (its orders and history stay; nothing is merged silently, no duplicate is left) and answers a token for it.
 * 401 claim_proof_failed; 409 claim_needs_support (the session's account already has orders) / claim_method_conflict.
 */
export const POST = route({
  limit: 8, stepUp: "history",
  body: z.union([
    z.object({ email: z.string().min(3).max(254), password: z.string().min(1).max(256) }).strict(),
    z.object({ email: z.string().min(3).max(254), code: z.string().regex(/^\d{6}$/) }).strict(),
  ]),
}, async (req, b, id) => {
  const proof = "password" in b ? ({ kind: "password", email: b.email, password: b.password } as const) : ({ kind: "email_code", email: b.email, code: b.code } as const)
  const claims: any = require("jsonwebtoken").decode(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "")) ?? {}
  return claimEarlierAccount(req.scope, id!, req.headers.authorization, claims.auth_identity_id ?? null, proof, clientIp(req as any))
})
