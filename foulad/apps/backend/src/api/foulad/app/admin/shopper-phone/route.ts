import { appRoute } from "../../_route"
import { phoneSmsOverview } from "../../../../../lib/foulad/shopper-phone/admin"

/**
 * GET /sedra/app/admin/shopper-phone?recheck=1 — the shopper SMS overview for platform administrators signed in to
 * the Sedra app (any sign-in method, e.g. Google): the same data as GET /admin/sedra/shopper-phone (availability with
 * reasons, activation, limits, SMS sent per country, estimated cost, circuit breaker, settings history). ADR 0018.
 */
export const GET = appRoute({ superAdmin: true, limit: 30 }, async (req) =>
  phoneSmsOverview(req.scope, process.env, String((req.query as any)?.recheck ?? "") === "1"))
