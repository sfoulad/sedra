import { z } from "zod"
import { route } from "../../_lib"
import { claimUsername, getMyUsername, setDiscoverable } from "../../../../../lib/foulad/usernames"

/** GET /sedra/customer/account/username: your username, whether people can find you by it, and when it can next change. */
export const GET = route({ stepUp: "history" }, async (req, _b, id) => ({ username: await getMyUsername(req.scope, "customer", id!) }))

/** POST /sedra/customer/account/username { username }: claim or change it (once every 30 days). Same rules as /sedra/app/me/username. */
export const POST = route({ limit: 20, stepUp: "history", body: z.object({ username: z.string().max(60) }).strict() }, async (req, b, id) => ({ username: await claimUsername(req.scope, "customer", id!, b.username) }))

/** PATCH /sedra/customer/account/username { discoverable }: opt out of (or back into) being found by exact lookup. */
export const PATCH = route({ limit: 20, stepUp: "history", body: z.object({ discoverable: z.boolean() }).strict() }, async (req, b, id) => ({ username: await setDiscoverable(req.scope, "customer", id!, b.discoverable) }))
