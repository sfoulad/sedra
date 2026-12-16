import { z } from "zod"
import { route } from "../../../_lib"
import * as A from "../../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** GET /sedra/customer/account/orders/:id — items, totals, payment (outstanding, method, instructions), delivery status, tracking and requests. */
export const GET = route({ stepUp: { table: "order", param: "id" } }, async (req, _b, id, tenant) => A.getOrder(req.scope, id!, req.params.id, tenant))
