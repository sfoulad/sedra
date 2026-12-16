import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { appRoute } from "../../_route"
import { TENANT_MODULE } from "../../../../../modules/tenant"
import { QA_CTES, includeTestParam, qaAuditSql } from "../../../../../lib/foulad/production-metrics"

/**
 * GET /sedra/app/admin/mcp?days=1|7|30[&include_test=1] — MCP and AI governance: credentials, usage by credential and
 * channel, denials and pending approvals they created. One aggregate query; no per-business loops.
 * Production by default: QA credentials (test_identity, or every seat on a test business) and QA calls (production-
 * metrics.ts) are left out and summarised under `qa`; include_test=1 lists them too, labelled is_test. A QA credential
 * with production calls in the window (a genuine fault on a real business) is always listed (is_test: true).
 */
export const GET = appRoute({ superAdmin: true, limit: 60 }, async (req) => {
  const days = [1, 7, 30].includes(Number((req.query as any).days)) ? Number((req.query as any).days) : 7
  const includeTest = includeTestParam((req.query as any).include_test)
  const since = new Date(Date.now() - days * 864e5)
  const s = req.scope as any
  const pg = s.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const clients = await s.resolve(TENANT_MODULE).listApiClients({}, { take: 1000, order: { created_at: "DESC" } })
  const [{ rows }, { rows: qaClients }] = await Promise.all([
    pg.raw(
      `with ${QA_CTES}
       select a.actor_id, a.channel, a.status, ${qaAuditSql("a")} as qa, count(*)::int as calls, max(a.created_at) as last_call
         from foulad_audit_log a where a.deleted_at is null and a.actor_type = 'api_client' and a.created_at >= ?
        group by 1, 2, 3, 4`,
      [since.toISOString()]
    ),
    pg.raw(`with ${QA_CTES} select id from qa_client`),
  ])
  const testClient = new Set<string>(qaClients.map((r: any) => r.id))
  const counted = rows.filter((r: any) => includeTest || !r.qa)
  const usage = (id: string) => counted.filter((r: any) => r.actor_id === id)
  const tally = (u: any[]) => {
    const sum = (f: (r: any) => boolean) => u.filter(f).reduce((n: number, r: any) => n + r.calls, 0)
    return { total: sum(() => true), via_mcp: sum((r) => r.channel === "mcp"), denied: sum((r) => r.status === "denied"), failed: sum((r) => r.status === "failed"), approvals_requested: sum((r) => r.status === "pending_approval") }
  }
  // A QA credential's calls on REAL businesses that are genuine faults count as production (production-metrics.ts), so
  // a QA credential with such calls in the window is listed by default too (is_test: true), never hidden.
  const withProductionCalls = new Set(rows.filter((r: any) => !r.qa).map((r: any) => r.actor_id))
  const listed = clients.filter((c: any) => includeTest || !testClient.has(c.id) || withProductionCalls.has(c.id))
  return {
    endpoint: "https://mcp.sedra.one",
    window_days: days,
    test_data_included: includeTest,
    credentials: listed.map((c: any) => ({
      id: c.id, name: c.name, kind: c.kind, status: c.status, key_prefix: c.key_prefix, scopes: c.scopes?.scopes ?? [],
      expires_at: c.expires_at, last_used_at: c.last_used_at, is_test: testClient.has(c.id),
      calls: tally(usage(c.id)),
    })),
    excluded_test_credentials: clients.length - listed.length,
    qa: {
      credentials: clients.filter((c: any) => testClient.has(c.id)).length, calls: tally(rows.filter((r: any) => r.qa)),
      // Faults of QA credentials on real businesses: counted in production and listed above.
      production_calls_by_qa_credentials: tally(rows.filter((r: any) => !r.qa && testClient.has(r.actor_id))),
    },
  }
})
