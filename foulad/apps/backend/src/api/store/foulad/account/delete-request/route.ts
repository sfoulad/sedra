import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "../../../../../lib/foulad/http"
import { eraseCustomer } from "../../../../../lib/foulad/customers"

/** POST /store/sedra/account/delete-request { confirm: "DELETE" } — erase personal data and sign-in; orders stay for the businesses' records. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try { res.json(await eraseCustomer(req.scope, req.auth_context.actor_id, String((req.body as any)?.confirm ?? ""), "self")) } catch (e) { sendError(res, e) }
}
