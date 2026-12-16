import { z } from "zod"
import { appRoute } from "../../../../_route"
import { inputOf, invokeForApp } from "../../../../../../../lib/foulad/app-invoke"

/** GET …/calendar/preferences — the business's calendar preferences (members). */
export const GET = appRoute({}, async (req, _b, ctx) => invokeForApp(req, ctx!, "calendar.preferences.get", {}))

/** PUT …/calendar/preferences { countries?, hidden_event_keys?, lead_days?, max_discount_pct?, idempotency_key?, dry_run? } (managers). */
export const PUT = appRoute({ limit: 30, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => invokeForApp(req, ctx!, "calendar.preferences.set", inputOf(b), b))
