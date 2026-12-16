import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { invokeForApp } from "../../../../../../../../lib/foulad/app-invoke"

/** POST …/campaigns/:id/retry { idempotency_key?, dry_run? } — schedule a failed campaign again after re-checking it (managers). */
export const POST = appRoute({ limit: 30, body: z.object({ idempotency_key: z.string().max(128).optional(), dry_run: z.boolean().optional() }).strict() }, async (req, b, ctx) => invokeForApp(req, ctx!, "campaigns.retry", { id: req.params.id }, b))
