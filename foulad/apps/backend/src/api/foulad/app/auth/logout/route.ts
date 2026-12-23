import { appRoute } from "../../_route"
import { endActAsGrantsForUser } from "../../../../../lib/foulad/act-as-end"
import { revokeSession } from "../../../../../lib/foulad/app-auth"

/** POST /foulad/app/auth/logout — revoke this device's session. */
export const POST = appRoute({}, async (req, _b, ctx) => {
  await revokeSession(req.scope, ctx!.sessionId)
  await endActAsGrantsForUser(req.scope, ctx!.actor.id, ctx!.actor.id, "signed_out")
  return { signed_out: true }
})
