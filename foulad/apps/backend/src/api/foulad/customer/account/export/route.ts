import { route } from "../../_lib"
import { customerDataExport } from "../../../../../lib/foulad/customers"

/** GET /sedra/customer/account/export — everything Sedra holds about you (JSON). */
export const GET = route({ limit: 5, stepUp: "phone_strong" }, async (req, _b, id) => customerDataExport(req.scope, id!))
