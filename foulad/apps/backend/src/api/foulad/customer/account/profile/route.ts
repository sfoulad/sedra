import { Modules } from "@medusajs/framework/utils"
import { z } from "zod"
import { route } from "../../_lib"
import * as A from "../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** GET/POST /sedra/customer/account/profile — name, phone, preferred language; email and sign-in methods are read-only here. */
export const GET = route({ stepUp: "history" }, async (req, _b, id) => A.getProfile(req.scope, id!))
export const POST = route({ limit: 30, stepUp: async (b: any, req: any, id: string) => {
  // A change of name or email is an account change (step-up); saving the same values, or other fields, is not.
  const keys = ["first_name", "last_name", "email"].filter((k) => b?.[k] !== undefined)
  if (!keys.length) return "history"
  const [cu] = await req.scope.resolve(Modules.CUSTOMER).listCustomers({ id }, { take: 1 })
  return keys.some((k) => (b[k] ?? null) !== (cu?.[k] ?? null)) ? "phone_strong" : "history"
}, body: z.object({ first_name: z.string().max(80).nullable().optional(), last_name: z.string().max(80).nullable().optional(), phone: z.string().max(30).nullable().optional(), preferred_language: z.enum(["en", "ar"]).nullable().optional() }).strict() }, async (req, b, id) => A.updateProfile(req.scope, id!, b))
