import { z } from "zod"
import { route } from "../../_lib"
import * as A from "../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** POST /sedra/customer/auth/id-token { provider: apple|google, id_token, nonce?, full_name? } — sign in with an Apple or Google ID token (apps and web). */
export const POST = route({ auth: false, limit: 20, body: z.object({ provider: z.enum(["apple", "google", "phone"]), id_token: z.string().min(20).max(5000), nonce: z.string().max(200).optional(), full_name: z.string().max(120).optional() }).strict()
  // Apple's raw nonce is required and at least 16 characters, as on the app route.
  .refine((b) => b.provider !== "apple" || (b.nonce?.length ?? 0) >= 16, { path: ["nonce"], message: "Apple sign-in needs the raw nonce (at least 16 characters)" }) }, async (req, b) =>
  Auth.signInWithProviderToken(req.scope, b.provider, b.id_token, b.nonce, b.full_name ?? null))
