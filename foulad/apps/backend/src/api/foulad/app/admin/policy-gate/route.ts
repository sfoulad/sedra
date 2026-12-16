import { z } from "zod"
import { appRoute } from "../../_route"
import { auditStrict } from "../../../../../lib/foulad/admin-audit"
import { FouladError } from "../../../../../lib/foulad/errors"
import { resolveTenant } from "../../../../../lib/foulad/pipeline"
import { writeTenantSettingKeys } from "../../../../../lib/foulad/tenant-settings"
import { featureEnabled } from "../../../../../lib/foulad/feature-flags"

/**
 * POST /sedra/app/admin/policy-gate { tenant: <id or handle>, disabled: boolean, reason: string (3-300 chars) }
 * Emergency disable (or re-enable) of the business policy gate for ONE business (setting policy_gate_disabled). Platform
 * administrators only; never offered to MCP, merchants or assistants. Idempotent: setting the state a business is already in
 * changes nothing and returns changed:false. Every call is audited (policy.gate.disable / policy.gate.enable, with the reason
 * and whether it changed anything). The audit row is written BEFORE the setting and a failed audit write fails the call, so a change
 * cannot succeed unaudited (a rare audit row without a change is possible if the setting write then fails; it records changed:true intent). The deployment-wide switch is SEDRA_DISABLE_POLICY_GATE (an environment change).
 * GET ?tenant=<id or handle> returns the state of both switches.
 */
const state = (t: any) => ({ tenant_id: t.id, handle: t.handle, business_disabled: t.settings?.policy_gate_disabled === true, global_enabled: featureEnabled("policy_gate") })

export const GET = appRoute({ superAdmin: true }, async (req) => {
  const ref = String((req.query as any)?.tenant ?? "")
  const t = ref ? await resolveTenant(req.scope, ref) : null
  if (!t) throw new FouladError("not_found", "Business not found")
  return state(t)
})

export const POST = appRoute(
  { superAdmin: true, limit: 20, body: z.object({ tenant: z.string().trim().min(1).max(80), disabled: z.boolean(), reason: z.string().trim().min(3).max(300) }).strict() },
  async (req, b, ctx) => {
    const t = await resolveTenant(req.scope, b.tenant)
    if (!t) throw new FouladError("not_found", "Business not found")
    const current = t.settings?.policy_gate_disabled === true
    const changed = current !== b.disabled
    // Audit first and fail the call if the audit cannot be written: a kill-switch change must never succeed unaudited.
    // (admin-audit.audit() swallows errors by design for other routes, so this route uses the strict variant.)
    await auditStrict(req.scope, ctx!.actor, t.id, b.disabled ? "policy.gate.disable" : "policy.gate.enable", "sensitive", { disabled: b.disabled, reason: b.reason }, { changed, was_disabled: current, tenant_id: t.id, handle: t.handle })
    if (changed) await writeTenantSettingKeys(req.scope, t.id, { policy_gate_disabled: b.disabled })
    return { ...state(t), business_disabled: b.disabled, changed }
  }
)
