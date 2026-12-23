import { appRoute } from "../../../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../../../lib/foulad/tenant-access"
import { checkDomain, servingContext, servingFor } from "../../../../../../../../lib/foulad/website"
import { domainView } from "../../../../../../../../lib/foulad/domain-status"

/** POST …/domains/:id/check — re-check DNS ownership and the Cloudflare status now (managers and above, as the domains.check capability); also runs automatically every 10-15 minutes. */
export const POST = appRoute({ limit: 30 }, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "manager")
  assertNotVendorSeat(ctx!.actor, t.id)
  const r: any = await checkDomain(req.scope, t.id, req.params.id)
  return { ...r, domain: { ...domainView(r.domain), ...servingFor(r.domain, await servingContext(req.scope, t.id)) } }
})
