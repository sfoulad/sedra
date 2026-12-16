import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { audit } from "../../../../../../../../lib/foulad/admin-audit"
import { resolveTenant } from "../../../../../../../../lib/foulad/pipeline"
import { assertQaClockAllowedIn, qaAdvanceBusiness } from "../../../../../../../../lib/foulad/subscriptions/qa-advance"

const Body = z.object({ now: z.string().datetime({ offset: true }) }).strict()

/**
 * POST …/subscription/qa/advance { now } — QA ONLY. Runs the subscription daily job for this one business at the supplied time
 * (Tap renewals and retries, trial, grace and period-end transitions, lost hosted payments). Allowed only for a QA test business
 * in sandbox mode, to its owner in a QA session or to a platform administrator; everything else is 403 `qa_only`. Never touches
 * any other business. Not a capability: AI assistants cannot call it. Contract: docs/contracts/subscriptions.md.
 */
export const POST = appRoute({ limit: 60, body: Body }, async (req, b, ctx) => {
  const t = await resolveTenant(req.scope, req.params.tenant)
  assertQaClockAllowedIn(ctx!.actor, t)
  const out = await qaAdvanceBusiness(req.scope, ctx!.actor, t, new Date(b.now))
  await audit(req.scope, ctx!.actor, t!.id, "subscription.qa.advance", "write", { now: b.now }, { charged: out.charged, transitions: out.transitions })
  return out
})
