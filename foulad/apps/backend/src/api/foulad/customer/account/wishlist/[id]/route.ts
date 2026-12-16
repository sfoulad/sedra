import { z } from "zod"
import { route } from "../../../_lib"
import * as A from "../../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** DELETE /sedra/customer/account/wishlist/:id (wishlist item id or product id). */
export const DELETE = route({ limit: 60, stepUp: "history" }, async (req, _b, id) => A.removeFromWishlist(req.scope, id!, req.params.id))
