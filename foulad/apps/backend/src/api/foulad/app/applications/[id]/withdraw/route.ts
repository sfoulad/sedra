import { appRoute } from "../../../_route"
import { APP_ACCESS_MODULE } from "../../../../../../modules/app-access"
import { withdrawApplication } from "../../../../../../lib/foulad/tenant-owner-lock"
import { FouladError } from "../../../../../../lib/foulad/errors"

/** POST /foulad/app/applications/:id/withdraw */
export const POST = appRoute({}, async (req, _b, ctx) => {
  const access = (req.scope as any).resolve(APP_ACCESS_MODULE)
  const [a] = await access.listVendorApplications({ id: req.params.id, applicant_user_id: ctx!.actor.id }, { take: 1 })
  if (!a) throw new FouladError("not_found", "Application not found")
  if (a.status !== "pending") throw new FouladError("conflict", `Application is ${a.status}`)
  // Conditional (still pending and not being decided): never over a decision or an approval in progress.
  if (!(await withdrawApplication(req.scope, a.id, ctx!.actor.id))) throw new FouladError("conflict", "The application is being decided or was already decided. Try again in a moment", { reason: "approval_in_progress", retryable: true })
  return { id: a.id, status: "withdrawn" }
})
