import { z } from "zod"
import { appRoute } from "../../../../_route"
import { inputOf, invokeForApp } from "../../../../../../../lib/foulad/app-invoke"

/** GET …/campaigns/:id — one campaign with its revision (members). */
export const GET = appRoute({}, async (req, _b, ctx) => invokeForApp(req, ctx!, "campaigns.get", { id: req.params.id }))

/** PATCH …/campaigns/:id { if_revision, title?, overlay?, starts_at?, ends_at?, timezone?, idempotency_key?, dry_run? } — any edit returns it to draft (managers). */
export const PATCH = appRoute({ limit: 60, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => invokeForApp(req, ctx!, "campaigns.update", { ...inputOf(b), id: req.params.id }, b))
