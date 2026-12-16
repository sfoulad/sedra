import { z } from "zod"
import { appRoute } from "../../../../../../_route"
import { invokeForApp } from "../../../../../../../../../lib/foulad/app-invoke"

/** POST …/campaigns/opportunities/:id/dismiss { reason?, idempotency_key?, dry_run? } — the merchant declines the proposal (managers; people only). */
export const POST = appRoute({ limit: 30, body: z.object({ reason: z.string().max(300).optional(), idempotency_key: z.string().max(128).optional(), dry_run: z.boolean().optional() }).strict() }, async (req, b, ctx) =>
  invokeForApp(req, ctx!, "campaigns.opportunities.dismiss", { id: req.params.id, ...(b.reason ? { reason: b.reason } : {}) }, { idempotency_key: b.idempotency_key, dry_run: b.dry_run }))
