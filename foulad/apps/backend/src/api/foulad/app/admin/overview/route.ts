import { appRoute } from "../../_route"
import { salesByBusiness } from "../../../../../lib/foulad/analytics"
import { LEGACY_CURRENCY_REPORTS_FALLBACK, clientReadsCurrencyReports } from "../../../../../lib/foulad/app-client"
import { hasMixedBusiness } from "../../../../../lib/foulad/currency-reports"
import { auditSummary, includeTestParam, pendingApplicationsSplit, pendingApprovalsSplit, recentActivity, PROBLEM_BUCKETS } from "../../../../../lib/foulad/production-metrics"
import { legacyUsage } from "../../../../../lib/foulad/legacy"
import { TENANT_MODULE } from "../../../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../../../modules/agent-governance"
import { DEVICE_MODULE } from "../../../../../modules/device"
import { isTestBusiness } from "../../../../../lib/foulad/test-business"
import { latestQaIsolation } from "../../../../../lib/foulad/qa-isolation-monitor"

const countBy = (rows: any[], key: string) => rows.reduce((m: Record<string, number>, r) => ((m[r[key] ?? "unknown"] = (m[r[key] ?? "unknown"] ?? 0) + 1), m), {})

/**
 * GET /sedra/app/admin/overview — one aggregated platform summary for the super-admin home (super admin).
 * Optional ?days=7|30|90 for the sales window (default 30).
 *
 * Production business metrics exclude QA activity by default (authoritative flags, see production-metrics.ts):
 * waiting_list, approvals, operations_24h and recent_activity count production only, and the QA figures are reported
 * apart under qa_activity. ?include_test=1 adds QA activity back into those figures (test_data_included: true).
 * problems_24h separates server errors, application failures, client validation errors, security refusals and
 * approval rejections; the app headlines problems_24h.headline (production server errors + application failures).
 */
export const GET = appRoute({ superAdmin: true, limit: 60 }, async (req) => {
  const days = [7, 30, 90].includes(Number((req.query as any)?.days)) ? Number((req.query as any).days) : 30
  const includeTest = includeTestParam((req.query as any)?.include_test)
  const s = req.scope as any
  const tenants = s.resolve(TENANT_MODULE), gov = s.resolve(AGENT_GOVERNANCE_MODULE), devices = s.resolve(DEVICE_MODULE)
  const since24h = new Date(Date.now() - 864e5)
  const [allTenants, clients, devs, jobs] = await Promise.all([
    tenants.listTenants({}, { take: 10000, select: ["id", "handle", "status", "mode", "settings"] }),
    tenants.listApiClients({}, { take: 5000, select: ["id", "status", "kind", "last_used_at", "test_identity"] }),
    devices.listDevices({}, { take: 5000 }),
    gov.listJobRuns({}, { take: 50 }),
  ])
  const salesFrom = new Date(Date.now() - days * 864e5)
  const [summary, recent, byBusiness, approvals, applications, isolation] = await Promise.all([
    auditSummary(req.scope, since24h), // one scan: operations and problem buckets
    recentActivity(req.scope, { includeTest, limit: 10 }),
    salesByBusiness(req.scope, { from: salesFrom, to: new Date() }),
    pendingApprovalsSplit(req.scope),
    pendingApplicationsSplit(req.scope),
    latestQaIsolation(req.scope).catch(() => ({ status: "unavailable" })),
  ])
  const opsSplit = summary.operations, problems = summary.problems
  const ops = includeTest ? [...opsSplit.production, ...opsSplit.qa] : opsSplit.production
  const sum = (a: any, b: any) => Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + (b[k] ?? 0)]))
  const reported = includeTest ? (sum(problems.production, problems.qa) as typeof problems.production) : problems.production
  const pendingApprovals = approvals.production.pending + (includeTest ? approvals.qa.pending : 0)
  const pendingApplications = applications.production.pending + (includeTest ? applications.qa.pending : 0)
  // Merchant counts exclude internal test businesses (QA fixtures); they are reported apart. So do the AI
  // credentials and devices that belong only to test businesses (QA operator credentials, the QA vending machine).
  const realTenants = allTenants.filter((t: any) => !isTestBusiness(t))
  const testIds = new Set(allTenants.filter((t: any) => isTestBusiness(t)).map((t: any) => t.id))
  const clientSeats = clients.length ? await tenants.listTenantMembers({ actor_type: "api_client", actor_id: clients.map((c: any) => c.id) }, { take: 20000, select: ["actor_id", "tenant_id"] }) : []
  const seatsOf = (id: string) => clientSeats.filter((m: any) => m.actor_id === id)
  const isTestClient = (c: any) => { if (c.test_identity === true) return true; const seats = seatsOf(c.id); return seats.length > 0 && seats.every((m: any) => testIds.has(m.tenant_id)) }
  const realClients = clients.filter((c: any) => !isTestClient(c))
  const realDevs = devs.filter((d: any) => !testIds.has(d.tenant_id))
  const calls = (rows: any[]) => rows.reduce((n: number, r: any) => n + r.calls, 0)
  const calls24h = calls(ops)
  const problems24h = ops.filter((r: any) => r.status === "failed" || r.status === "denied").reduce((n: number, r: any) => n + r.calls, 0)
  return {
    generated_at: new Date().toISOString(),
    test_data_included: includeTest,
    businesses: { total: realTenants.length, by_status: countBy(realTenants, "status"), by_mode: countBy(realTenants, "mode"), test_businesses: allTenants.length - realTenants.length },
    waiting_list: { pending: pendingApplications, production_pending: applications.production.pending, qa_pending: applications.qa.pending },
    approvals: {
      pending: pendingApprovals, production_pending: approvals.production.pending, qa_pending: approvals.qa.pending,
      // Pending but already past expiry: the expire-approvals job marks them expired; nobody can approve them.
      production_actionable: approvals.production.actionable,
    },
    ai_and_integrations: {
      active: realClients.filter((c: any) => c.status === "active").length,
      revoked: realClients.filter((c: any) => c.status !== "active").length,
      used_last_24h: realClients.filter((c: any) => c.last_used_at && new Date(c.last_used_at) >= since24h).length,
      by_kind: countBy(realClients.filter((c: any) => c.status === "active"), "kind"),
      test_credentials: clients.length - realClients.length,
    },
    devices: {
      total: realDevs.length, by_status: countBy(realDevs, "status"),
      seen_last_24h: realDevs.filter((d: any) => d.last_seen_at && new Date(d.last_seen_at) >= since24h).length,
      test_devices: devs.length - realDevs.length,
    },
    operations_24h: { calls: calls24h, failed_or_denied: problems24h, by_channel_and_status: ops },
    problems_24h: {
      headline: {
        count: reported.server_errors + reported.application_failures,
        includes: ["server_errors", "application_failures"],
        description: "Genuine faults: server errors (5xx, unexpected exceptions) and application failures (404/409 on valid calls).",
      },
      ...Object.fromEntries(PROBLEM_BUCKETS.map((b) => [b, reported[b]])),
      total: reported.total,
      production: problems.production,
      qa: problems.qa,
    },
    qa_activity: {
      description: "Automated QA and test identities/businesses (authoritative flags). Not production activity.",
      calls_24h: calls(opsSplit.qa),
      problems_24h: problems.qa,
      approvals_pending: approvals.qa.pending,
      seller_applications_pending: applications.qa.pending,
      // Latest daily QA isolation check of the designated QA businesses (snapshot, alerts); monitoring, not errors.
      isolation_monitor: isolation,
    },
    // Temporary (REMOVE-WHEN: see LEGACY_CURRENCY_REPORTS_FALLBACK): an older build shows a business's first row as that
    // business's sales. With a mixed-currency business the whole block is withheld (it is optional to those builds):
    // dropping only its rows would understate the per-currency platform totals.
    // An incomplete block (null money) is withheld from EVERY client: a build that reads currency rows but not completeness would show 0.
    ...(byBusiness.some((r: any) => r.completeness === "incomplete")
      ? { sales_incomplete: true }
      : LEGACY_CURRENCY_REPORTS_FALLBACK && !clientReadsCurrencyReports(req.headers as any) && hasMixedBusiness(byBusiness)
      ? { legacy_currency_view: true }
      : {
        sales: {
          days, from: salesFrom.toISOString(),
          note: "Merchant sales (GMV), not Sedra revenue. Amounts are decimal strings.",
          by_business: byBusiness,
        },
      }),
    jobs: jobs.map((j: any) => ({ name: j.name, status: j.status, last_finished_at: j.last_finished_at })),
    recent_activity: recent,
    legacy_api_usage: legacyUsage(),
  }
})
