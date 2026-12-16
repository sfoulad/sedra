import { runQaIsolationMonitor, businessSnapshot } from "../qa-isolation-monitor"
import { auditBusiness } from "../qa-metrics-audit"
import { withHeartbeat } from "../jobs"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

const PREV = { "qa-shop": { exists: true, test_business: true, status: "active", non_test_customers: 0 } }

function container(opts: { details?: any; failLog?: boolean; sql?: string[]; realCustomers?: number }) {
  const updates: any[] = []
  const gov = {
    listJobRuns: async () => [{ id: "job_1", name: "qa-isolation-monitor", runs: 3, details: opts.details ?? null }],
    updateJobRuns: async (u: any) => (updates.push(u), { id: "job_1", runs: 3, ...u }),
    createJobRuns: async (u: any) => ({ id: "job_1", ...u }),
  }
  const pg = {
    raw: async (sql: string) => {
      opts.sql?.push(sql)
      if (/from foulad_tenant where (deleted_at is null and )?(id|handle) = \?/.test(sql)) return { rows: [{ id: "t1", handle: "qa-shop", status: "active", created_at: new Date("2026-11-01"), settings: { test_business: true } }] }
      return { rows: [{ non_test_customers: opts.realCustomers ?? 0 }] }
    },
  }
  const logger = { info: () => { if (opts.failLog) throw new Error("log sink down") }, warn: () => {}, error: () => {} }
  return { updates, c: { resolve: (k: string) => (k === AGENT_GOVERNANCE_MODULE ? gov : k === "__pg_connection__" ? pg : k === "logger" ? logger : { listPlatformAdmins: async () => [] }) } as any }
}

describe("QA isolation monitor hardening", () => {
  it("a failed run keeps the previous snapshot in the job row, so the next run still compares and alerts", async () => {
    const { c, updates } = container({ details: { snapshot: PREV }, failLog: true })
    await expect(withHeartbeat(c, "qa-isolation-monitor", () => runQaIsolationMonitor(c))).rejects.toThrow(/log sink down/)
    const failed = updates.find((u) => u.status === "failed")
    expect(failed.details).toEqual({ snapshot: PREV, error: "log sink down" })

    // Next run reads that row: the baseline survived, so a change is still an alert.
    const next = container({ details: failed.details, realCustomers: 1 })
    const r: any = await runQaIsolationMonitor(next.c)
    expect(r.baseline).toBe(false)
    expect(r.alerts).toEqual([{ handle: "qa-shop", kind: "isolation_degraded", detail: "non_test_customers 0 -> 1" }])
  })
  it("reads the latest order summary of the business's own orders only", async () => {
    const sql: string[] = []
    const { c } = container({ sql })
    await businessSnapshot(c, { handle: "qa-shop" })
    const q = sql.find((x) => /paid_orders_by_non_test_customers/.test(x))!
    expect(q).not.toMatch(/distinct on \(order_id\)/)
    expect(q).toMatch(/lateral \(select os\.totals from order_summary os where os\.order_id = ro\.id/)
    expect(q).not.toMatch(/metadata/) // customer metadata is shopper-writable: not trusted
  })
  it("the dry-run audit scopes order summaries the same way", async () => {
    const sql: string[] = []
    const { c } = container({ sql })
    await auditBusiness(c, { handle: "qa-shop" })
    const q = sql.find((x) => /with_captured_payment/.test(x))!
    expect(q).not.toMatch(/distinct on \(order_id\)/)
    expect(q).toMatch(/lateral \(select os\.totals from order_summary os where os\.order_id = o\.id/)
  })
})
