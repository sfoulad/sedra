import { appRoute } from "../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { moduleStates } from "../../../../../../lib/foulad/business-modules"
import { businessRoles, channelsFor, operatorOf } from "../../../../../../lib/foulad/architecture"

/**
 * GET /sedra/app/businesses/:tenant/sales-channels — every channel this business can sell through (members).
 * Each channel: id, kind, status, active, approval_status (marketplace participation only) and actions (endpoints).
 * Several channels can be active at once. Operator mode is reported apart as marketplace_operator.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id)
  const { modules } = await moduleStates(req.scope, t.id)
  const sales_channels = await channelsFor(req.scope, t, modules)
  return {
    tenant_id: t.id, sales_channels,
    active_channels: sales_channels.filter((c) => c.active).map((c) => c.id),
    business_roles: await businessRoles(req.scope, t, modules),
    marketplace_operator: await operatorOf(req.scope, t, modules),
  }
})
