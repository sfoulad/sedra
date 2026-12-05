import { z } from "zod"
import { appRoute } from "../../../../_route"
import { BUSINESS_MODULE } from "../../../../../../../modules/business"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { getPolicy } from "../../../../../../../lib/foulad/onboarding/policy"

/**
 * POST /sedra/app/admin/plans/:code/status { status: active|retired, version?, reason } (Platform Admin) — retire or
 * re-activate a plan version (latest by default) without code changes. Businesses pinned to it keep it (plans.ts);
 * retired versions are no longer offered or assigned. Retiring the configured Free or QA plan makes registration
 * report free_plan_not_configured / qa_plan_not_configured until another plan is set. Audited.
 */
export const POST = appRoute({ superAdmin: true, limit: 20, body: z.object({ status: z.enum(["active", "retired"]), version: z.number().int().min(1).optional(), reason: z.string().min(2).max(500) }).strict() }, async (req, b, ctx) => {
  const svc = (req.scope as any).resolve(BUSINESS_MODULE)
  const code = String(req.params.code)
  const [plan] = await svc.listPlans(b.version ? { code, version: b.version } : { code }, { take: 1, order: { version: "DESC" } })
  if (!plan) throw new FouladError("not_found", "Plan not found")
  if (b.status === "retired" && plan.is_default) throw new FouladError("conflict", "Choose another default plan before retiring the default", { reason: "plan_is_default" })
  const updated = await svc.updatePlans({ id: plan.id, status: b.status })
  const policy = await getPolicy(req.scope)
  const warnings = b.status === "retired" ? [policy.free_plan_code === code && "this was the Free plan: registration now reports free_plan_not_configured", policy.qa_plan_code === code && "this was the QA plan"].filter(Boolean) : []
  await audit(req.scope, ctx!.actor, null, "admin.plans.status", "sensitive", { code, version: plan.version, status: b.status, reason: b.reason }, { warnings })
  return { plan: { code: updated.code, version: updated.version, status: updated.status }, warnings }
})
