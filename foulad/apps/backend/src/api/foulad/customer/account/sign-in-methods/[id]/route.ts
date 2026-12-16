import { z } from "zod"
import { route } from "../../../_lib"
import * as A from "../../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** DELETE /sedra/customer/account/sign-in-methods/:id — never the last one. */
export const DELETE = route({ limit: 10, stepUp: "phone_strong" }, async (req, _b, id) => Auth.removeSignInMethod(req.scope, id!, req.params.id))
