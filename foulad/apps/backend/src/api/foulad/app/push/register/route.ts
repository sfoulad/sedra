import { z } from "zod"
import { appRoute } from "../../_route"
import { APP_ACCESS_MODULE } from "../../../../../modules/app-access"

/** POST /foulad/app/push/register { token, environment } — APNs device token for this user, bound to the calling session (unregistered when that session is revoked). */
export const POST = appRoute({ body: z.object({ token: z.string().regex(/^[0-9a-fA-F]{32,200}$/), environment: z.enum(["sandbox", "production"]).default("production"), app_version: z.string().max(40).optional() }) }, async (req, b, ctx) => {
  const svc = (req.scope as any).resolve(APP_ACCESS_MODULE)
  const [d] = await svc.listPushDevices({ token: b.token }, { take: 1 })
  const data = { user_id: ctx!.actor.id, session_id: ctx!.sessionId, environment: b.environment, app_version: b.app_version ?? null, enabled: true, last_seen_at: new Date() }
  const device = d ? await svc.updatePushDevices({ id: d.id, ...data }) : await svc.createPushDevices({ token: b.token, platform: "ios", ...data })
  return { registered: true, id: device.id }
})
