import { z } from "zod"
import { route } from "../../../../_lib"
import * as A from "../../../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** GET /sedra/customer/account/orders/:id/reorder — items that can be added to a cart again (prices are recalculated at checkout). */
export const GET = route({ stepUp: { table: "order", param: "id" } }, async (req, _b, id, tenant) => A.reorderItems(req.scope, id!, req.params.id, tenant))
