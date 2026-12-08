import { appRoute } from "../../../_route"
import { tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { listTenantActAsSessions } from "../../../../../../lib/foulad/act-as"

/**
 * GET …/act-as-sessions?limit= (Beta) — the business's owners see every Act as Business session on it, newest first:
 * who (administrator), why, when, and whether it is active, expired or ended. Owners only.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
  return { sessions: await listTenantActAsSessions(req.scope, t.id, Number((req.query as any).limit ?? 20) || 20) }
})
