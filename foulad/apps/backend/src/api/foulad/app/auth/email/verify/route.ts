import { z } from "zod"
import { appRoute } from "../../../_route"
import { consumeEmailCode } from "../../../../../../lib/foulad/customer-auth"
import { userForIdentity, issueSession, auditQaSession } from "../../../../../../lib/foulad/app-auth"
import { QA_SESSION_PROVIDER } from "../../../../../../lib/foulad/qa-auth"
import { attributableClientIp } from "../../../../../../lib/foulad/client-ip"

/** POST /sedra/app/auth/email/verify — confirm the code and sign in (links to the account with this verified email). */
export const POST = appRoute({ auth: false, limit: 10, body: z.object({ email: z.string().max(254), code: z.string().max(10), device_name: z.string().max(80).optional() }).strict() }, async (req, b) => {
  const { email, credential } = await consumeEmailCode(req.scope, b.email, b.code, "app", attributableClientIp(req as any))
  // A QA-obtained code gives a QA session: confined to test businesses, tagged, never the super-admin bootstrap.
  const qa = credential === "qa"
  const userId = await userForIdentity(req.scope, { provider: "email", subject: email, email, emailVerified: true, emailAuthoritative: true, privateRelay: false, ...(qa ? { credential: "qa" as const } : {}) })
  if (qa) await auditQaSession(req.scope, userId, "email", email)
  return issueSession(req.scope, userId, qa ? QA_SESSION_PROVIDER : "email", b.device_name)
})
