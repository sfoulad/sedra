import { z } from "zod"
import { appRoute } from "../../../../_route"
import { inputOf, invokeForApp } from "../../../../../../../lib/foulad/app-invoke"

/** POST …/calendar/events { name, recurrence, lead_days?, key?, idempotency_key?, dry_run? } — the business's own event (managers). */
export const POST = appRoute({ limit: 30, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => invokeForApp(req, ctx!, "calendar.events.create", inputOf(b), b))
