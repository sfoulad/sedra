import { z } from "zod"
import { appRoute } from "../../../_route"
import { audit } from "../../../../../../lib/foulad/admin-audit"
import { runOfficeIntegrationChecks } from "../../../../../../lib/foulad/native-ai/admin"

/**
 * POST /sedra/app/admin/native-ai/activation-check { tenant_id, deployed_sha } — runs the Core-side Living Office
 * integration checks on one internal test business (deterministic, no AI) and records them when they all pass.
 * deployed_sha must be the running build's SHA (FOULAD_BUILD_SHA / RAILWAY_GIT_COMMIT_SHA); a different or unknown
 * SHA fails the checks. Activation then needs Sedra-Apple's confirmation and, in a separate call, the owner's approval
 * (POST …/native-ai/control { activation }; owner approval only from an actor in SEDRA_OWNER_ACTOR_IDS). A new deploy
 * (different SHA) clears the activation until the steps are repeated.
 */
export const POST = appRoute({ superAdmin: true, limit: 10, body: z.object({ tenant_id: z.string().min(3).max(64), deployed_sha: z.string().regex(/^[0-9a-f]{7,40}$/) }).strict() }, async (req, b, ctx) => {
  const r = await runOfficeIntegrationChecks(req.scope, ctx!.actor.id, b.tenant_id, b.deployed_sha)
  await audit(req.scope, ctx!.actor, b.tenant_id, "native_ai.office_activation.check", "write", b, { passed: r.passed })
  return r
})
