import { z } from "zod"
import { route } from "../../_lib"
import * as A from "../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** GET/POST /sedra/customer/account/cart — your open cart at this store (recover it on any device). */
export const GET = route({ stepUp: "history" }, async (req, _b, id, tenant) => { if (!tenant) throw new FouladError("invalid_input", "Store key required"); return A.savedCart(req.scope, id!, tenant) })
export const POST = route({ limit: 60, stepUp: "history", body: z.object({ cart_id: z.string().max(64).nullable() }).strict() }, async (req, b, id, tenant) => { if (!tenant) throw new FouladError("invalid_input", "Store key required"); return A.rememberCart(req.scope, id!, tenant, b.cart_id) })
