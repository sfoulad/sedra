import { z } from "zod"
import { route } from "../../_lib"
import * as A from "../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** GET /sedra/customer/account/orders?limit&offset — your orders (this store with a publishable key, every Sedra store without). */
export const GET = route({ stepUp: "history" }, async (req, _b, id, tenant) => A.listOrders(req.scope, id!, { tenantId: tenant, limit: Number((req.query as any).limit ?? 20) || 20, offset: Number((req.query as any).offset ?? 0) || 0 }))
