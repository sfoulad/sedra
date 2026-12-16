import { route } from "../../../_lib"
import { checkUsername } from "../../../../../../lib/foulad/usernames"

/** GET /sedra/customer/account/username/check?u= -> { available, reason? } (`taken`, `reserved`, `invalid`, `too_soon`). */
export const GET = route({ limit: 60, stepUp: "history" }, async (req, _b, id) => checkUsername(req.scope, "customer", id!, String((req.query as any)?.u ?? "")))
