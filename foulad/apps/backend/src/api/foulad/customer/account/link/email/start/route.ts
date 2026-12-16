import { z } from "zod"
import { route } from "../../../../_lib"
import { startEmailSignIn } from "../../../../../../../lib/foulad/customer-auth"

/** POST /sedra/customer/account/link/email/start { email, locale? } — sends a LINK code to the address to add (signed-in shopper; a separate code namespace, never a sign-in code). */
export const POST = route({ limit: 5, stepUp: "never", body: z.object({ email: z.string().min(3).max(254), locale: z.enum(["en", "ar"]).optional() }).strict() }, async (req, b) =>
  startEmailSignIn(req.scope, b.email, b.locale ?? "en", null, "link"))
