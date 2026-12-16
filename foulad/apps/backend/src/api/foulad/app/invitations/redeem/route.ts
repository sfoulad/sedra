import { withRequestContext } from "../../../../../lib/foulad/authz"
import { z } from "zod"
import { appRoute } from "../../_route"
import { redeemInvitationCode } from "../../../../../lib/foulad/app-auth"
import { actorFromUser } from "../../../../../lib/foulad/actor"
import { describeAccess } from "../../_access"

/** POST /foulad/app/invitations/redeem { code } — join a business with an invite code (works with Apple "Hide my email"). */
export const POST = appRoute({ limit: 10, body: z.object({ code: z.string().regex(/^(FOS|SDR)-[A-Z0-9]{4}-[A-Z0-9]{4}$/i) }) }, async (req, b, ctx) => {
  const joined = await redeemInvitationCode(req.scope, b.code, ctx!.actor.id, ctx!.actor)
  return { joined, me: await describeAccess(req.scope, withRequestContext(await actorFromUser(req.scope, ctx!.actor.id), req.headers as any, req.query as any)) }
})
