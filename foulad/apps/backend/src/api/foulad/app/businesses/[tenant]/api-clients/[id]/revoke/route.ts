import { appRoute } from "../../../../../_route"
import { tenantFor } from "../../../../../../../../lib/foulad/tenant-access"
import { revokeApiClient } from "../../../../../../../../lib/foulad/api-clients"
import { TENANT_MODULE } from "../../../../../../../../modules/tenant"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/** POST /sedra/app/businesses/:tenant/api-clients/:id/revoke — immediate, irreversible (owners). */
export const POST = appRoute({ limit: 20 }, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
  const members = await req.scope.resolve(TENANT_MODULE).listTenantMembers({ actor_type: "api_client", actor_id: req.params.id, tenant_id: t.id }, { take: 1 })
  if (!members.length) throw new FouladError("not_found", "API client not found")
  // Audited inside revokeApiClient (ADR 0015).
  return revokeApiClient(req.scope, ctx!.actor, req.params.id)
})
