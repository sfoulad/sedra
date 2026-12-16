import { z } from "zod"
import { appRoute } from "../../../_route"
import { startEmailSignIn } from "../../../../../../lib/foulad/customer-auth"
import { attributableClientIp } from "../../../../../../lib/foulad/client-ip"

/** POST /sedra/app/auth/email/start — send a 6-digit sign-in code to an email address (merchant accounts). */
export const POST = appRoute({ auth: false, limit: 5, body: z.object({ email: z.string().max(254), locale: z.enum(["en", "ar"]).default("en"), dev_secret: z.string().max(200).optional() }).strict() }, async (req, b) =>
  startEmailSignIn(req.scope, b.email, b.locale, b.dev_secret ?? null, "app", attributableClientIp(req as any))
)
