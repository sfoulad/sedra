import { z } from "zod"
import { appRoute } from "../../_route"
import { qaReviewer, qaCleanup, QA_SUITE_EMAIL } from "../../../../../lib/foulad/onboarding/qa"

/**
 * POST /sedra/app/qa/cleanup { dry_run?, tenant_ids?, emails? } — QA reviewers only. Suspends exactly the listed
 * business ids, and of those only self-service QA-plan test businesses created by a QA suite identity
 * (qa-sedra-suite-*); others are refused and reported. Revokes unused invitations of the listed QA suite emails only.
 * Without tenant_ids and emails nothing is changed (no "all QA businesses" mode).
 */
export const POST = appRoute({ limit: 5, body: z.object({ dry_run: z.boolean().optional(), tenant_ids: z.array(z.string().min(1).max(64)).max(50).optional(), emails: z.array(z.string().regex(QA_SUITE_EMAIL)).max(20).optional() }).strict() }, async (req, b, ctx) => {
  const reviewer = await qaReviewer(req.scope, ctx!.actor)
  return qaCleanup(req.scope, reviewer, b)
})
