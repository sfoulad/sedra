import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { tenantFor } from "../../../../../../../../lib/foulad/tenant-access"
import { updateConnection } from "../../../../../../../../lib/foulad/ai-authorization"
import { GRANTABLE_SCOPES, type Scope } from "../../../../../../../../lib/foulad/authz"

/**
 * POST /sedra/app/businesses/:tenant/ai/connections/:id { access?, scopes?, name? } — change an AI assistant's
 * access level or permissions (owner). Disconnect with POST …/:id/revoke.
 */
export const POST = appRoute({ limit: 30, body: z.object({ access: z.enum(["read_only", "assistant"]).optional(), scopes: z.array(z.enum(GRANTABLE_SCOPES as [Scope, ...Scope[]])).min(1).optional(), name: z.string().min(1).max(100).optional() }).strict() }, async (req, b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
  return updateConnection(req.scope, ctx!.actor, t.id, req.params.id, b as any)
})
