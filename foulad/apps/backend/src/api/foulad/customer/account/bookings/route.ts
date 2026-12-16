import { z } from "zod"
import { route } from "../../_lib"
import * as A from "../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** GET /sedra/customer/account/bookings — your reservations (this store, or every Sedra store). */
export const GET = route({ stepUp: "history" }, async (req, _b, id, tenant) => ({ bookings: await A.listBookings(req.scope, id!, tenant) }))
