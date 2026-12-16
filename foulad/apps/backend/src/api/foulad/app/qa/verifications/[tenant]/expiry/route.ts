import { z } from "zod"
import { appRoute } from "../../../../_route"
import { qaReviewer, qaTenant, qaAudit } from "../../../../../../../lib/foulad/onboarding/qa"
import { processExpiries } from "../../../../../../../lib/foulad/onboarding/verification"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { assertNotPermanentQa } from "../../../../../../../lib/foulad/onboarding/qa-permanent"

/**
 * POST /sedra/app/qa/verifications/:tenant/expiry { at? } — runs licence expiry processing for ONE test business,
 * optionally at a simulated future time (up to 400 days ahead), so expiry, grace and renewal can be proven in
 * production without editing data. Test businesses only.
 */
export const POST = appRoute({ limit: 20, body: z.object({ at: z.iso.datetime({ offset: true }).optional() }).strict() }, async (req, b, ctx) => {
  const reviewer = await qaReviewer(req.scope, ctx!.actor)
  const t = await qaTenant(req.scope, req.params.tenant)
  // Simulated expiry can lock sales: never on a permanent QA business.
  await assertNotPermanentQa(req.scope, t, "verification.expiry", `qa_reviewer:${reviewer.id}`)
  const at = b.at ? new Date(b.at) : new Date()
  if (at.getTime() < Date.now() - 60_000 || at.getTime() > Date.now() + 400 * 864e5) throw new FouladError("invalid_input", "at must be now or up to 400 days ahead", { reason: "invalid_time" })
  const r = await processExpiries(req.scope, at, { tenantIds: [t.id] })
  await qaAudit(req.scope, reviewer.id, t.id, "qa.verification.expiry", { at: at.toISOString() })
  return { tenant_id: t.id, at: at.toISOString(), ...r }
})
