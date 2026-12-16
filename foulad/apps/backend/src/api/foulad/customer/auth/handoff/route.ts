import { z } from "zod"
import { route } from "../../_lib"
import { startHandoff } from "../../../../../lib/foulad/customers"
import { customerAuthTime, customerSfSince } from "../../../../../lib/foulad/customer-auth"

/**
 * POST /sedra/customer/auth/handoff { host, code_challenge } (customer token) — used by sedra.one/account to sign the
 * same customer in on a store ("sedra.one/<address>" or a store's own domain). One-time code, 120 seconds, PKCE.
 */
export const POST = route({ limit: 30, body: z.object({ host: z.string().min(4).max(260), code_challenge: z.string().length(43) }).strict() }, async (req, b) =>
  startHandoff(req.scope, (req as any).auth_context, b.host, b.code_challenge, customerAuthTime(req.headers.authorization), customerSfSince(req.headers.authorization), req.headers.authorization))
