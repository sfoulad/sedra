import { z } from "zod"
import { appRoute } from "../../../_route"
import { inputOf, invokeForApp } from "../../../../../../lib/foulad/app-invoke"

/** GET …/campaigns?state=scheduled,active&limit — the business's campaigns (members). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const q: any = req.query ?? {}
  const input: any = {}
  if (typeof q.state === "string" && q.state) input.state = q.state.split(",").map((s: string) => s.trim()).filter(Boolean)
  if (q.limit !== undefined) input.limit = Number(q.limit)
  return invokeForApp(req, ctx!, "campaigns.list", input)
})

/** POST …/campaigns { title?, pack_id?, pack_version?, occurrence_id?, overlay?, starts_at?, ends_at?, timezone?, idempotency_key?, dry_run? } — a draft (managers). */
export const POST = appRoute({ limit: 30, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => invokeForApp(req, ctx!, "campaigns.create", inputOf(b), b))
