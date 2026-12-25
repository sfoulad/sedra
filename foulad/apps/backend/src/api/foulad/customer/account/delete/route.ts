import { z } from "zod"
import { route } from "../../_lib"
import { eraseCustomer } from "../../../../../lib/foulad/customers"

/** POST /sedra/customer/account/delete { confirm: "DELETE" } — erases personal data and sign-in; stores keep their order records. */
export const POST = route({ limit: 5, stepUp: "phone_strong", body: z.object({ confirm: z.string().max(10) }).strict() }, async (req, b, id) => eraseCustomer(req.scope, id!, b.confirm, "self"))
