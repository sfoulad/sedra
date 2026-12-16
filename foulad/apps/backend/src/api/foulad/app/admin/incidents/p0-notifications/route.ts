import { appRoute } from "../../../_route"
import { misdirectedNotificationEvidence } from "../../../../../../lib/foulad/incident-p0-notifications"

/**
 * GET /sedra/app/admin/incidents/p0-notifications — P0 2026-12-05 incident evidence, computed now: business
 * notifications held by people without a current membership (counts, types, ids and dates; never content).
 * Platform administration only, audited.
 */
export const GET = appRoute({ superAdmin: true, limit: 10 }, async (req) => misdirectedNotificationEvidence(req.scope))
