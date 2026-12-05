import { NO_PLANS } from "./plan-fakes"
import { BUSINESS_MEMORY_MODULE } from "../../../modules/business-memory"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { getCapability } from "../capabilities"

/** In-memory stand-ins for the business-memory module, tenant module and Postgres compare-and-set (unit tests only). */
export type Row = Record<string, any>
const TABLE: Record<string, string> = {
  MemoryEntries: "foulad_memory_entry", BusinessObjectives: "foulad_business_objective", BusinessDecisions: "foulad_business_decision", BusinessActivities: "foulad_business_activity",
  BusinessPolicies: "foulad_business_policy", BusinessPlans: "foulad_business_plan", BusinessAssignments: "foulad_business_assignment", BusinessRecommendations: "foulad_business_recommendation",
  BusinessReviews: "foulad_business_review", WorkspaceSettings: "foulad_business_workspace_settings",
}
let seq = 0

/**
 * The fake database clock. Like the foulad_stamp_db_time trigger, the "database" stamps created_at / updated_at itself
 * (millisecond precision) and the app's Date.now() never enters a row. `skewMs` shifts the database clock away from
 * the app clock; `freeze(ms)` pins it so several rows share one timestamp. Unfrozen, it advances by at least 1 ms per
 * stamp (clock_timestamp() between statements).
 */
export type FakeClock = { skewMs: number; frozen: number | null; last: number; now(): number; stamp(): Date; freeze(ms?: number): void; unfreeze(): void }
export function fakeClock(skewMs = 0): FakeClock {
  const k: FakeClock = {
    skewMs, frozen: null, last: 0,
    now: () => k.frozen ?? Math.max(Date.now() + k.skewMs, k.last),
    stamp: () => { const t = k.frozen ?? Math.max(Date.now() + k.skewMs, k.last + 1); k.last = Math.max(k.last, t); return new Date(t) },
    freeze: (ms) => { k.frozen = ms ?? k.now() },
    unfreeze: () => { k.frozen = null },
  }
  return k
}

export function fakeContainer(o: { members?: Row[]; approvals?: Row[]; salesSummary?: Row[]; clock?: FakeClock; ledger?: any; clients?: Row[]; tenant?: Row; provider?: any; query?: any } = {}) {
  const clock = o.clock ?? fakeClock()
  const db: Record<string, Row[]> = Object.fromEntries(Object.values(TABLE).map((t) => [t, []]))
  const cmp = (rv: any, v: any) => {
    if (v === null) return rv == null
    if (Array.isArray(v)) return v.includes(rv)
    if (v instanceof Date) return rv instanceof Date && +rv === +v
    if (v && typeof v === "object") {
      if (rv == null) return false // SQL: comparisons with NULL are never true
      const x = rv instanceof Date ? +rv : rv
      return Object.entries(v).every(([op, w]: any) => { const y = w instanceof Date ? +w : w; return op === "$gt" ? x > y : op === "$gte" ? x >= y : op === "$lt" ? x < y : op === "$lte" ? x <= y : true })
    }
    return rv === v
  }
  const match = (r: Row, f: Row) => Object.entries(f).every(([k, v]) => cmp(r[k], v)) && !r.deleted_at
  const service: any = {}
  for (const [name, table] of Object.entries(TABLE)) {
    service[`list${name}`] = async (f: Row = {}, opt: any = {}) => {
      let rows = db[table].filter((r) => match(r, f))
      const ord = opt.order && Object.entries(opt.order)[0]
      if (ord) rows = [...rows].sort((a: any, b: any) => ((a[ord[0]] ?? 0) > (b[ord[0]] ?? 0) ? 1 : -1) * (ord[1] === "DESC" ? -1 : 1))
      return rows.slice(0, opt.take ?? 1000)
    }
    service[`create${name}`] = async (d: Row) => {
      const now = clock.stamp()
      const row: Row = { id: `${table.replace("foulad_", "")}_${String(++seq).padStart(6, "0")}`, version: 1, deleted_at: null, ...d, created_at: now, updated_at: now }
      if (table === "foulad_memory_entry" && row.key && db[table].some((r) => r.tenant_id === row.tenant_id && r.key === row.key && r.status === "active")) throw Object.assign(new Error("duplicate key"), { code: "23505" })
      db[table].push(row)
      return row
    }
    service[`update${name}`] = async (d: any) => {
      if (Array.isArray(d)) return Promise.all(d.map((x) => service[`update${name}`](x)))
      if (d.selector) { const rows = db[table].filter((r) => match(r, d.selector)); rows.forEach((r) => Object.assign(r, d.data, { updated_at: clock.stamp() })); return rows }
      const r = db[table].find((x) => x.id === d.id)!
      Object.assign(r, d, { created_at: r.created_at, updated_at: clock.stamp() })
      return r
    }
    service[`delete${name}`] = async (ids: string[]) => { db[table] = db[table].filter((r) => !ids.includes(r.id)) }
  }
  const pg = {
    raw: async (sql: string, params: any[] = []) => {
      if (sql.includes("clock_timestamp()")) return { rows: [{ ms: String(clock.now()) }] }
      // qa-visibility.ts: no test businesses in these fixtures.
      if (sql.includes("foulad_tenant t where")) return { rows: [] }
      const table = sql.match(/"(foulad_[a-z_]+)"/)?.[1]
      if (!table) return { rows: [...new Set(db.foulad_business_objective.concat(db.foulad_business_assignment).map((r) => r.tenant_id))].map((tenant_id) => ({ tenant_id })) }
      if (sql.startsWith("select")) { const r = db[table].find((x) => x.id === params[0] && x.tenant_id === params[1]); return { rows: r ? [r] : [] } }
      const cols = [...sql.matchAll(/"([a-z_]+)" = \?/g)].map((m) => m[1])
      const vals = params.slice(0, cols.length)
      const [id, tenant, version, ...statuses] = params.slice(cols.length)
      const r = db[table].find((x) => x.id === id && x.tenant_id === tenant && x.version === version && (!statuses.length || statuses.includes(x.status)))
      if (!r) return { rows: [] }
      cols.forEach((c, n) => (r[c] = vals[n]))
      if (sql.includes("version = version + 1")) r.version++
      r.updated_at = clock.stamp()
      return { rows: [{ version: r.version }] }
    },
  }
  const members = o.members ?? [{ tenant_id: "ten_a", actor_type: "user", actor_id: "user_1", role: "owner" }, { tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_1", role: "manager" }, { tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_2", role: "manager" }]
  const tenants = {
    listApiClients: async (f: Row = {}) => (o.clients ?? [{ id: "apic_1", name: "My Claude", kind: "ai_assistant", scopes: { connected: { client: "Claude‮" } } }, { id: "apic_2", name: "ChatGPT", kind: "ai_assistant", scopes: { connected: { client: "ChatGPT" } } }]).filter((c) => !f.id || (Array.isArray(f.id) ? f.id.includes(c.id) : f.id === c.id)),
    listTenantMembers: async (f: Row = {}) => members.filter((m) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(m[k]) : m[k] === v))),
    retrieveTenant: async (id: string) => ({ id, handle: "qa-shop", default_currency_code: "bhd", status: "active", timezone: "Asia/Bahrain", ...(o.tenant ?? {}) }),
    listTenants: async () => [{ id: "ten_a", handle: "qa-shop", default_currency_code: "bhd", status: "active", timezone: "Asia/Bahrain", ...(o.tenant ?? {}) }],
  }
  const approvals: Row[] = (o.approvals = o.approvals ?? [])
  const gov = {
    listApprovalRequests: async (f: Row = {}) => approvals.filter((a) => (!f.id || a.id === f.id) && (!f.status || a.status === f.status) && (!f.tenant_id || a.tenant_id === f.tenant_id)),
    createApprovalRequests: async (d: Row) => { const a = { id: `apr_${++seq}`, status: "pending", ...d }; approvals.push(a); return a },
    listAuditLogs: async () => [],
  }
  const c = { resolve: (k: string) => (k === BUSINESS_MEMORY_MODULE ? service : k === TENANT_MODULE ? tenants : k === "foulad_business" ? NO_PLANS : k === AGENT_GOVERNANCE_MODULE ? gov : k === "__pg_connection__" ? pg : k === "logger" ? { warn() {}, error() {} } : k === "sedraAiLedgerStore" ? o.ledger : k === "sedraAiProvider" ? o.provider : k === "query" ? o.query : undefined) }
  return { c, db, clock, approvals, service }
}

export const assistant = { type: "api_client" as const, id: "apic_1", name: "AI", scopes: ["memory:read", "memory:write"] as any, platformAdmin: false, memberships: { ten_a: "manager" as const } }
export const chatgpt = { ...assistant, id: "apic_2", name: "GPT" }
export const person = { type: "user" as const, id: "user_1", scopes: "*" as const, platformAdmin: false, memberships: { ten_a: "owner" as const } }
export const ctxOf = (container: any, actor: any, tenantId = "ten_a") => ({ container, actor, tenantId, vendorId: null, channel: (actor.type === "user" ? "app" : "mcp") as any, requestId: "req_1" })
export const run = (name: string, ctx: any, input: any) => { const cap = getCapability(name)!; return cap.handler(ctx, cap.input.parse(input)) as Promise<any> }
