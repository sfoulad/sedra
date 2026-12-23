import { z } from "zod"
import { appRoute } from "../../../_route"
import { tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { addDomain, instructionsWithProvider, servingContext, servingFor } from "../../../../../../lib/foulad/website"
import { domainView } from "../../../../../../lib/foulad/domain-status"
import { audit } from "../../../../../../lib/foulad/admin-audit"
import { WEBSITE_MODULE } from "../../../../../../modules/website"

/**
 * GET …/domains — this business's custom domains with DNS instructions, step state (dns_required, verifying, ssl_pending,
 * active, error) and readable errors (en/ar) (members). The free address sedra.one/<address> is not a domain row.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  const rows = await (req.scope as any).resolve(WEBSITE_MODULE).listDomains({ tenant_id: t.id, status: { $ne: "removed" } }, { take: 50 })
  const sctx = await servingContext(req.scope, t.id)
  return { domains: await Promise.all(rows.map(async (d: any) => ({ ...domainView(d), ...servingFor(d, sctx), instructions: await instructionsWithProvider(d) }))) }
})

/**
 * POST …/domains { hostname, connect_apex? } — add a custom domain you own (owner, plan feature custom_domains). Audited.
 * The default is www.<domain>: a root domain is connected as www unless connect_apex is true. name.sedra.one subdomains
 * are no longer offered. Returns the DNS instructions and the step state.
 */
export const POST = appRoute({ limit: 20, body: z.object({ hostname: z.string().min(4).max(253), connect_apex: z.boolean().optional(), replaces_domain_id: z.string().optional() }).strict() }, async (req, b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
  const d = await addDomain(req.scope, t.id, b.hostname, { connect_apex: b.connect_apex, replaces_domain_id: b.replaces_domain_id })
  await audit(req.scope, ctx!.actor, t.id, "domains.add", "write", b, { domain_id: d.id, status: d.status })
  return { domain: { ...domainView(d), ...servingFor(d, await servingContext(req.scope, t.id)) }, instructions: await instructionsWithProvider(d) }
})
