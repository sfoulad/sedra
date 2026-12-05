import { appRoute } from "../_route"
import { describeAccess } from "../_access"
import { acceptPendingInvitationsForUser } from "../../../../lib/foulad/app-auth"
import { actorFromUser } from "../../../../lib/foulad/actor"
import { withRequestContext } from "../../../../lib/foulad/authz"

/**
 * GET /foulad/app/me — who am I, which experience to show, my businesses and vendor seats. Invitations addressed to my
 * proven email since I signed in are accepted first, so a business I just joined is in this same response.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  let actor = ctx!.actor
  const joined = await acceptPendingInvitationsForUser(req.scope, actor.id, { via: "me", actor })
  if (joined.length) actor = withRequestContext(await actorFromUser(req.scope, actor.id), req.headers as any, req.query as any)
  const tenant = typeof (req.query as any)?.tenant === "string" ? String((req.query as any).tenant).slice(0, 100) : undefined
  return describeAccess(req.scope, actor, { tenant })
})
