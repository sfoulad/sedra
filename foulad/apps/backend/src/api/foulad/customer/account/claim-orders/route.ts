import { z } from "zod"
import { route } from "../../_lib"
import * as A from "../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** POST /sedra/customer/account/claim-orders — attaches past guest orders placed with an email you have proved. */
export const POST = route({ limit: 10, stepUp: "phone_strong" }, async (req, _b, id) => A.claimGuestOrders(req.scope, id!))
