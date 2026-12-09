import { z } from "zod"
import { appRoute } from "../../../_route"
import { setPolicy } from "../../../../../../lib/foulad/onboarding/policy"

/**
 * POST /sedra/app/admin/accounting/pause { paused, reason } — pause or resume the START of new accounting ledgers for real
 * merchants, platform-wide (platform admins). Ledgers already running, the outbox, reports and reconciliation are never
 * touched; a queued request waits and the merchant sees "paused". Stored with history in the platform policy.
 */
export const POST = appRoute({ superAdmin: true, body: z.object({ paused: z.boolean(), reason: z.string().min(3).max(500) }).strict() }, async (req, b, ctx) =>
  setPolicy(req.scope, ctx!.actor.id, "accounting_provisioning_paused", b.paused, b.reason)
)
