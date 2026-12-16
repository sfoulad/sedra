import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "../../../../../lib/foulad/http"
import { startHandoff } from "../../../../../lib/foulad/customers"
import { rateLimit } from "../../../../../lib/foulad/rate-limit"
import { FouladError } from "../../../../../lib/foulad/errors"
import { customerAuthTime, customerSfSince } from "../../../../../lib/foulad/customer-auth"

/**
 * POST /store/sedra/auth/handoff { host, code_challenge } (customer bearer) — one-time code (120 s) to sign the same
 * customer in on another Sedra store host. code_challenge = BASE64URL(SHA-256(code_verifier)), held by the destination.
 */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    if (!rateLimit(`handoff:${req.auth_context.actor_id}`, 30).allowed) throw new FouladError("rate_limited", "Too many requests")
    const b = (req.body ?? {}) as any
    res.setHeader("Cache-Control", "no-store")
    res.json(await startHandoff(req.scope, req.auth_context as any, String(b.host ?? ""), String(b.code_challenge ?? ""), customerAuthTime(req.headers.authorization), customerSfSince(req.headers.authorization), req.headers.authorization))
  } catch (e) { sendError(res, e) }
}
