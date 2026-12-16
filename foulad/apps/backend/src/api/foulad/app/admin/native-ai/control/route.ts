import { appRoute } from "../../../_route"
import { audit } from "../../../../../../lib/foulad/admin-audit"
import { ControlChange, controlView, currentControl, setControl } from "../../../../../../lib/foulad/native-ai/admin"

/**
 * GET /sedra/app/admin/native-ai/control — native AI execution control: kill switches (environment and runtime),
 * allow-list of internal test businesses, verified monthly credits, 20% reserve, ceilings, model prices, warnings and
 * suspension (docs/native-ai-execution.md). Platform administrators only.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => controlView(await currentControl(req.scope)))

/**
 * POST … { if_version, enabled?, allowed_tenants?, period_credit_usd_e4?, safety_margin_usd_e4?, platform_ceiling_usd_e4?,
 * tenant_ceiling_usd_e4?, tenant_ceilings?, run_ceiling_usd_e4?, model_prices?, resume?, reason? } — audited.
 */
export const POST = appRoute({ superAdmin: true, limit: 20, body: ControlChange }, async (req, b, ctx) => {
  const r = await setControl(req.scope, ctx!.actor.id, b)
  await audit(req.scope, ctx!.actor, null, "native_ai.control.set", "sensitive", b, { version: r.version, enabled: r.enabled, suspended_at: r.suspended_at })
  return r
})
