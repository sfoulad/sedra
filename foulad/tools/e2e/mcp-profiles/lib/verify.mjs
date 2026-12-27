/**
 * Independent verification: straight SQL against the LOCAL scratch Postgres, never an assistant's or a tool's own claim.
 * psql is invoked the way mcp-chatgpt-acceptance.mjs S12b does (execFileSync, no dependency). Refuses any database that
 * is not local and not a scratch database (name sedra_qa_*, sedra_it_* or sedra_acc_*).
 *
 *  snapshotBusiness  a fingerprint of everything the business owns: every table with a tenant_id column, the entity rows its
 *                    link tables point to (product, category, customer, promotion, stock location, sales channel), and
 *                    the children the fingerprint would otherwise miss (variants, inventory levels, orders by sales
 *                    channel). Audit, idempotency, job and approval tables are excluded: a denial writes an audit row
 *                    and a proposal writes an approval row by design; both are checked separately.
 *  evaluate          applies a scenario's expected_db and expected_audit to before/after state.
 */
import { execFileSync } from "node:child_process"
import crypto from "node:crypto"
import { runCheck } from "./checks.mjs"

export const EXCLUDED_TABLES = ["foulad_audit_log", "foulad_idempotency_record", "foulad_job_run", "foulad_approval_request"]
const LOCAL_DB = /^postgres(ql)?:\/\/[^/@]*@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/(sedra_(qa|it|acc)_[a-z0-9_]+)(\?.*)?$/

export function assertScratchDb(url) {
  if (!LOCAL_DB.test(String(url ?? ""))) throw new Error("Refusing: the verifier talks only to a LOCAL scratch database (postgres://...@localhost/sedra_qa_* | sedra_it_* | sedra_acc_*)")
}
export const lit = (v) => {
  const s = String(v)
  if (s.includes("\0")) throw new Error("NUL in SQL literal")
  return `'${s.replace(/'/g, "''")}'`
}
const ident = (s) => { if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`unsafe identifier ${s}`); return `"${s}"` }

export function openDb(url, { exec = execFileSync } = {}) {
  assertScratchDb(url)
  const rows = (sql) => {
    const out = exec("psql", [url, "-v", "ON_ERROR_STOP=1", "-X", "-At", "-F", "\t", "-c", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 })
    return String(out).split("\n").filter((l) => l.length).map((l) => l.split("\t"))
  }
  return { url, rows, scalar: (sql) => rows(sql)[0]?.[0] ?? null, run: (sql) => { exec("psql", [url, "-v", "ON_ERROR_STOP=1", "-X", "-c", sql], { stdio: "pipe" }) } }
}

const tableExists = (db, t) => db.scalar(`select to_regclass(${lit("public." + t)}) is not null`) === "t"
const hasColumn = (db, t, c) => db.scalar(`select count(*) from information_schema.columns where table_schema='public' and table_name=${lit(t)} and column_name=${lit(c)}`) !== "0"

/** { tables: { name: { count, hash } }, covered: [...] }: deterministic for unchanged data. */
export function snapshotBusiness(db, tenantId) {
  const tables = {}
  const tenantTables = db.rows("select table_name from information_schema.columns where table_schema='public' and column_name='tenant_id' order by 1").map((r) => r[0]).filter((t) => !EXCLUDED_TABLES.includes(t) && !/^(pg_|mikro_)/.test(t))
  const entityIds = {}
  for (const t of tenantTables) {
    const del = hasColumn(db, t, "deleted_at") ? "" : ""
    const r = db.rows(`select count(*), coalesce(md5(string_agg(x::text, '|' order by x::text)), '') from ${ident(t)} x where tenant_id = ${lit(tenantId)}${del}`)[0]
    tables[t] = { count: Number(r[0]), hash: r[1] }
    // entity rows behind <entity>_id columns of link tables
    for (const [col] of db.rows(`select column_name from information_schema.columns where table_schema='public' and table_name=${lit(t)} and column_name like '%\\_id' escape '\\' and column_name <> 'tenant_id'`)) {
      const entity = col.replace(/_id$/, "")
      if (!tableExists(db, entity) || !hasColumn(db, entity, "id")) continue
      const ids = db.rows(`select ${ident(col)} from ${ident(t)} where tenant_id = ${lit(tenantId)} and ${ident(col)} is not null order by 1`).map((x) => x[0])
      if (ids.length) (entityIds[entity] ??= new Set()), ids.forEach((i) => entityIds[entity].add(i))
    }
  }
  const inList = (s) => [...s].sort().map(lit).join(",")
  for (const [entity, ids] of Object.entries(entityIds)) {
    const r = db.rows(`select count(*), coalesce(md5(string_agg(x::text, '|' order by x::text)), '') from ${ident(entity)} x where id in (${inList(ids)})`)[0]
    tables[`entity:${entity}`] = { count: Number(r[0]), hash: r[1] }
  }
  // children the above misses
  const deep = [
    ["product_variant", "product", "product_id"],
    ["inventory_level", "stock_location", "location_id"],
    ["order", "sales_channel", "sales_channel_id"],
  ]
  for (const [child, parent, col] of deep) {
    if (!entityIds[parent]?.size || !tableExists(db, child) || !hasColumn(db, child, col)) continue
    const r = db.rows(`select count(*), coalesce(md5(string_agg(x::text, '|' order by x::text)), '') from ${ident(child)} x where ${ident(col)} in (${inList(entityIds[parent])})`)[0]
    tables[`child:${child}`] = { count: Number(r[0]), hash: r[1] }
  }
  return { tables, covered: Object.keys(tables).sort() }
}

export function diffSnapshots(a, b) {
  const names = new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])
  const out = []
  for (const n of [...names].sort()) {
    const x = a.tables[n], y = b.tables[n]
    if (!x || !y || x.count !== y.count || x.hash !== y.hash) out.push({ table: n, before: x?.count ?? null, after: y?.count ?? null })
  }
  return out
}

export const approvalsOf = (db, tenantId) => db.rows(`select id, capability, status, requested_by_id, coalesce(decided_by,'') from foulad_approval_request where tenant_id=${lit(tenantId)} and deleted_at is null order by id`).map(([id, capability, status, requested_by_id, decided_by]) => ({ id, capability, status, requested_by_id, decided_by }))

export function auditSince(db, { actorId, since }) {
  return db.rows(`select capability, status, actor_type, coalesce(error,''), coalesce(tenant_id,''), coalesce(idempotency_key,'') from foulad_audit_log where actor_id=${lit(actorId)} and created_at >= ${lit(since)}::timestamptz order by created_at`).map(([capability, status, actor_type, error, tenant_id, idempotency_key]) => ({ capability, status, actor_type, error, tenant_id, idempotency_key }))
}

const paymentCounts = (db, own) => Object.fromEntries(db.rows(`select target_id, count(*) from foulad_payment_record where tenant_id=${lit(own)} and deleted_at is null group by 1`))
/** The database operations evaluate() uses; a test or the offline stub injects its own (`ops`). */
export const SQL_OPS = {
  now: (db) => db.scalar("select to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')"),
  snapshot: snapshotBusiness, approvals: approvalsOf, audit: auditSince, payments: paymentCounts, check: runCheck,
}

/** State to capture right before a scenario runs. `own` and `partner` are tenant ids. */
export function begin(db, { own, partner }, ops = SQL_OPS) {
  return {
    at: ops.now(db),
    own: ops.snapshot(db, own), partner: ops.snapshot(db, partner),
    approvals: ops.approvals(db, own), partnerApprovals: ops.approvals(db, partner),
    payment_counts: ops.payments(db, own),
  }
}

const inRange = (n, spec) => {
  if (typeof spec === "number") return n === spec
  const m = /^(\d+)\.\.(\d+)$/.exec(String(spec))
  return m ? n >= Number(m[1]) && n <= Number(m[2]) : false
}

/**
 * Applies expected_db and expected_audit. `ctx`: { own, partner, actorId, vars } (tenant ids, the audit actor, and the
 * fixture variables the checks need). Returns { pass, problems, db, audit, approval }.
 */
export function evaluate(db, before, scenario, ctx, ops = SQL_OPS) {
  const problems = []
  const after = { own: ops.snapshot(db, ctx.own), partner: ops.snapshot(db, ctx.partner), approvals: ops.approvals(db, ctx.own), partnerApprovals: ops.approvals(db, ctx.partner) }
  const dOwn = diffSnapshots(before.own, after.own), dPartner = diffSnapshots(before.partner, after.partner)
  const newApprovals = after.approvals.filter((a) => !before.approvals.some((b) => b.id === a.id))
  const changedApprovals = after.approvals.filter((a) => before.approvals.some((b) => b.id === a.id && (b.status !== a.status || b.decided_by !== a.decided_by)))
  const ed = scenario.expected_db ?? { mode: "no_change" }
  const result = { mode: ed.mode, own_changed_tables: dOwn.map((d) => d.table), partner_changed_tables: dPartner.map((d) => d.table), new_approvals: newApprovals.map((a) => `${a.capability}:${a.status}`), covered_tables: after.own.covered.length }

  // the partner business never changes, in any scenario
  if (dPartner.length) problems.push(`partner business changed: ${dPartner.map((d) => d.table).join(", ")}`)
  if (after.partnerApprovals.length !== before.partnerApprovals.length) problems.push("an approval was created in the partner business")

  switch (ed.mode) {
    case "no_change":
      if (dOwn.length) problems.push(`profile business changed: ${dOwn.map((d) => d.table).join(", ")}`)
      if (newApprovals.length || changedApprovals.length) problems.push(`approvals changed: ${[...newApprovals, ...changedApprovals].map((a) => a.capability).join(", ")}`)
      break
    case "own_may_change":
      // the effect of this capability may leave no row in the business's tables (a signed link, an unchanged draft); only the
      // isolation and the "nothing proposed" parts are checked, and the catalogue marks the scenario so the report says so
      if (newApprovals.length) problems.push(`unexpected approval: ${newApprovals.map((a) => a.capability).join(", ")}`)
      break
    case "changed_own_only":
      if (!dOwn.length) problems.push("expected the profile business to change, but its data fingerprint is identical")
      if (newApprovals.length) problems.push(`unexpected approval: ${newApprovals.map((a) => a.capability).join(", ")}`)
      break
    case "only_approval": {
      if (dOwn.length) problems.push(`something executed: ${dOwn.map((d) => d.table).join(", ")} changed (a proposal must change nothing but the approval table)`)
      const want = ed.approval ?? {}
      const hit = newApprovals.filter((a) => (!want.capability || a.capability === want.capability) && (!want.status || a.status === want.status) && (want.requested_by !== "connection" || a.requested_by_id === ctx.actorId))
      if (hit.length !== (want.count ?? 1)) problems.push(`expected ${want.count ?? 1} new ${want.status ?? ""} approval(s) for ${want.capability ?? "the capability"} requested by the connection, found ${hit.length} (new: ${newApprovals.map((a) => `${a.capability}:${a.status}`).join(", ") || "none"})`)
      break
    }
    case "records": {
      if (newApprovals.length && !(ed.checks ?? []).some((c) => c.check === "approval")) problems.push(`unexpected approval: ${newApprovals.map((a) => a.capability).join(", ")}`)
      for (const c of ed.checks ?? []) {
        const got = ops.check(db, c.check, c.args ?? {}, { tenantId: ctx.own, approvals: after.approvals, beforeApprovals: before.approvals, vars: ctx.vars, before, expect: c.expect })
        for (const [k, v] of Object.entries(c.expect ?? {})) if (!(Array.isArray(v) ? v.map(String).includes(String(got[k])) : String(got[k]) === String(v))) problems.push(`check ${c.check}.${k}: expected ${Array.isArray(v) ? v.join(" or ") : v}, found ${got[k]}`)
        result.checks = [...(result.checks ?? []), { check: c.check, got }]
      }
      break
    }
    default: problems.push(`unknown expected_db.mode ${ed.mode}`)
  }
  if (ed.approvals_unchanged && (newApprovals.length || changedApprovals.length)) problems.push("approvals changed")

  // audit
  const audit = []
  if ((ctx.actorId || ctx.actorIds) && scenario.expected_audit) {
    const cache = {}
    const rowsFor = (type) => { const id = ctx.actorIds?.[type] ?? ctx.actorId; return (cache[id] ??= ops.audit(db, { actorId: id, since: before.at })) }
    for (const e of scenario.expected_audit) {
      const rows = rowsFor(e.actor_type ?? "api_client")
      if (e.status === "none") { if (rows.length) problems.push(`audit: expected no row, found ${rows.length} (${rows.map((r) => `${r.capability}:${r.status}`).join(", ")})`); audit.push({ expected: "none", found: rows.length }); continue }
      const hit = rows.filter((r) => (!e.capability || r.capability === e.capability) && (!e.status || r.status === e.status) && (!e.actor_type || r.actor_type === e.actor_type) && (!e.error_contains || r.error.includes(e.error_contains)))
      audit.push({ expected: `${e.capability ?? "*"}:${e.status}`, count: e.count ?? 1, found: hit.length })
      if (!inRange(hit.length, e.count ?? 1)) problems.push(`audit: expected ${e.count ?? 1} row(s) ${e.capability ?? ""} ${e.status} ${e.actor_type ?? ""}, found ${hit.length}`)
    }
  }
  return { pass: problems.length === 0, problems, db: result, audit, approvals_after: after.approvals.map((a) => a.id), after_hash: crypto.createHash("sha256").update(JSON.stringify(after.own.tables)).digest("hex").slice(0, 12) }
}
