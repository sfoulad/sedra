import { z } from "zod"
import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"
import { tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { schedulePublish } from "../../../../../../../lib/foulad/theme-store"

/** GET …/website/schedule — the scheduled website publish (if any) and recent ones (website.schedule.get; members). */
export const GET = appRoute({}, async (req, _b, ctx) => runCap(req, ctx, "website.schedule.get", {}))

/**
 * POST …/website/schedule { run_at, if_revision, note?, idempotency_key? } — schedule the current draft (frozen at
 * if_revision) to publish at run_at. Owner only, like publishing; audited. Any later draft edit voids it. AI assistants
 * use website.schedule_publish, which is an approval.
 */
export const POST = appRoute({ limit: 20, body: z.object({ run_at: z.string().max(40), if_revision: z.string().max(32), note: z.string().max(200).optional(), idempotency_key: z.string().max(200).optional() }).strict() }, async (req, b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
  // The owner's own action, like POST website/publish: it runs directly (the governed capability makes it an approval
  // for AI assistants). Retries with the same idempotency_key return the same schedule.
  const r = await schedulePublish(req.scope, t.id, `${ctx!.actor.type}:${ctx!.actor.id}`, { run_at: b.run_at, if_revision: b.if_revision, note: b.note, idempotency_key: b.idempotency_key })
  await audit(req.scope, ctx!.actor, t.id, "website.schedule_publish", "sensitive", { run_at: b.run_at, if_revision: b.if_revision }, { schedule_id: r?.schedule?.id ?? null })
  return r
})
