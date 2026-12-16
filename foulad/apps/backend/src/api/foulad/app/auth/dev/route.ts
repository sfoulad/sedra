import { z } from "zod"
import { appRoute } from "../../_route"
import { signInWith } from "../../../../../lib/foulad/app-auth"

/**
 * POST /sedra/app/auth/dev — developer-style sign-in (simulators, CI, production acceptance). Accepts the development
 * secret only in local development, and the QA secret (production keeps only SEDRA_QA_AUTH_SECRET_SHA256) anywhere.
 * QA sign-ins are always limited to reserved test identities and give confined, audited QA sessions
 * (lib/foulad/qa-auth.ts). 404 when neither secret is configured here, 401 when the secret is wrong.
 */
export const POST = appRoute(
  { auth: false, limit: 10, body: z.object({ secret: z.string().max(200), email: z.string().max(200), device_name: z.string().max(80).optional() }) },
  async (req, b) => signInWith(req.scope, "dev", b, b.device_name)
)
