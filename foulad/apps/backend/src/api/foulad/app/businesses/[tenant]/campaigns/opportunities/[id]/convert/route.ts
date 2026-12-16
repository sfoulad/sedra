import { z } from "zod"
import { appRoute } from "../../../../../../_route"
import { invokeForApp } from "../../../../../../../../../lib/foulad/app-invoke"

/** POST …/campaigns/opportunities/:id/convert { title?, idempotency_key?, dry_run? } — a DRAFT campaign from the proposal (managers). */
export const POST = appRoute({ limit: 30, body: z.object({ title: z.string().max(120).optional(), idempotency_key: z.string().max(128).optional(), dry_run: z.boolean().optional() }).strict() }, async (req, b, ctx) =>
  invokeForApp(req, ctx!, "campaigns.opportunities.convert", { id: req.params.id, ...(b.title ? { title: b.title } : {}) }, b))
