import { assertFeature } from "../../../../../../lib/foulad/business-modules"
import { z } from "zod"
import { appRoute } from "../../../_route"
import { tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { IssueApiClientBody, issueApiClient, listApiClients } from "../../../../../../lib/foulad/api-clients"
import { vendorScopeIn } from "../../../../../../lib/foulad/authz"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { audit } from "../../../../../../lib/foulad/admin-audit"

/** Merchant-issued AI assistant and integration credentials for ONE business (owners; not vendor seats). */
const IssueForBusiness = IssueApiClientBody.omit({ tenants: true }).extend({ role: z.enum(["viewer", "operator", "manager", "owner"]).default("viewer") }).strict()

async function ownerOf(req: any, ctx: any) {
  const t = await tenantFor(req.scope, ctx.actor, req.params.tenant, "owner")
  if (vendorScopeIn(ctx.actor, t.id)) throw new FouladError("forbidden", "Marketplace vendor seats cannot issue credentials")
  return t
}

/** GET /sedra/app/businesses/:tenant/api-clients?status=active|revoked — credentials with access to this business. */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await ownerOf(req, ctx)
  const status = (req.query as any)?.status
  const all = await listApiClients(req.scope, ctx!.actor, { tenantId: t.id, status: status === "active" || status === "revoked" ? status : undefined })
  return { api_clients: all.filter((c: any) => c.tenants.some((m: any) => m.tenant_id === t.id)).map((c: any) => ({ ...c, tenants: c.tenants.filter((m: any) => m.tenant_id === t.id) })) }
})

/** POST /sedra/app/businesses/:tenant/api-clients { name, kind, preset, scopes?, role, expires_in_days } — the token is in this response only. */
export const POST = appRoute({ limit: 20, body: IssueForBusiness }, async (req, b: z.infer<typeof IssueForBusiness>, ctx) => {
  const t = await ownerOf(req, ctx)
  await assertFeature(req.scope, t.id, "ai_integrations", "External AI and integrations are not included in this business's plan")
  const { role, ...rest } = b
  const r = await issueApiClient(req.scope, ctx!.actor, { ...rest, tenants: [{ tenant: t.id, role }] } as any)
  await audit(req.scope, ctx!.actor, t.id, "api_clients.issue", "sensitive", { name: b.name, kind: b.kind, preset: b.preset, role }, { id: r.api_client.id, key_prefix: r.api_client.key_prefix })
  return r
})
