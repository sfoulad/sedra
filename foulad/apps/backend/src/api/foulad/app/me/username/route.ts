import { z } from "zod"
import { appRoute } from "../../_route"
import { claimUsername, getMyUsername, setDiscoverable } from "../../../../../lib/foulad/usernames"
import { audit } from "../../../../../lib/foulad/admin-audit"

/** GET /sedra/app/me/username: the signed-in person's username, discoverability and when it can next change. */
export const GET = appRoute({}, async (req, _b, ctx) => ({ username: await getMyUsername(req.scope, "person", ctx!.actor.id) }))

/** POST /sedra/app/me/username { username }: claim or change (once every 30 days). */
export const POST = appRoute({ limit: 20, body: z.object({ username: z.string().max(60) }).strict() }, async (req, b, ctx) => {
  const out = await claimUsername(req.scope, "person", ctx!.actor.id, b.username)
  await audit(req.scope, ctx!.actor, null, "username.claim", "write", { username: out.username }, {})
  return { username: out }
})

/** PATCH /sedra/app/me/username { discoverable }: opt out of (or back into) being found by exact lookup. */
export const PATCH = appRoute({ limit: 20, body: z.object({ discoverable: z.boolean() }).strict() }, async (req, b, ctx) => ({
  username: await setDiscoverable(req.scope, "person", ctx!.actor.id, b.discoverable),
}))
