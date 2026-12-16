import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { invokeForApp } from "../../../../../../../../lib/foulad/app-invoke"

/** POST …/campaigns/:id/cancel { reason, idempotency_key?, dry_run? } — emergency stop, immediate (managers). */
export const POST = appRoute({ limit: 30, body: z.object({ reason: z.string().max(300), idempotency_key: z.string().max(128).optional(), dry_run: z.boolean().optional() }).strict() }, async (req, b, ctx) => invokeForApp(req, ctx!, "campaigns.cancel", { id: req.params.id, reason: b.reason }, b))
