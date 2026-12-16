import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * The created_at index on foulad_audit_log (platform overview: 24-hour summaries and newest activity).
 *
 * It is built with CREATE INDEX CONCURRENTLY, which never blocks audit inserts, and therefore NOT declared in the
 * AuditLog model or the module's migration snapshot: module migrations run inside a transaction, where CONCURRENTLY is
 * not allowed and a plain CREATE INDEX would block every audit write while it builds. Because the model does not
 * declare it, `medusa db:generate foulad_agent_governance` neither creates nor drops it (it compares the model with the
 * snapshot, not with the database). If it is ever declared in the model, regenerate with this index name and
 * `IF NOT EXISTS` semantics, or drop this script.
 *
 * Safe on every run: an existing valid index is kept; an INVALID leftover (from an interrupted concurrent build) is
 * dropped concurrently and rebuilt; a failure (lock_timeout, statement_timeout, anything) drops any INVALID leftover
 * and is reported, never thrown. Without the index the overview still works, only slower.
 */
export const AUDIT_CREATED_AT_INDEX = "IDX_foulad_audit_log_created_at"
const CREATE = `create index concurrently if not exists "${AUDIT_CREATED_AT_INDEX}" on "foulad_audit_log" ("created_at") where deleted_at is null`
const DROP = `drop index concurrently if exists "${AUDIT_CREATED_AT_INDEX}"`

type Pg = { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> }
export type IndexOutcome = { status: "exists" | "created" | "failed"; dropped_invalid: boolean; duration_ms: number; error?: string }

async function state(conn: Pg): Promise<"missing" | "valid" | "invalid"> {
  const { rows } = await conn.query(`select i.indisvalid as valid from pg_class c join pg_index i on i.indexrelid = c.oid where c.relname = $1`, [AUDIT_CREATED_AT_INDEX])
  return !rows.length ? "missing" : rows[0].valid ? "valid" : "invalid"
}

/** Runs on one dedicated connection (CONCURRENTLY needs autocommit and the session's timeouts). */
export async function ensureIndexOn(conn: Pg, o: { lockTimeoutMs?: number; statementTimeoutMs?: number } = {}): Promise<IndexOutcome> {
  const started = Date.now()
  let droppedInvalid = false
  const dropInvalid = async () => {
    if ((await state(conn)) === "invalid") {
      await conn.query(DROP)
      droppedInvalid = true
    }
  }
  try {
    // Short lock wait: CONCURRENTLY takes only a SHARE UPDATE EXCLUSIVE lock (inserts continue), but it must wait for
    // older transactions; give up quickly instead of queueing behind a long one.
    await conn.query(`set lock_timeout = ${Math.max(100, Math.floor(o.lockTimeoutMs ?? 5000))}`)
    await conn.query(`set statement_timeout = ${Math.max(1000, Math.floor(o.statementTimeoutMs ?? 15 * 60_000))}`)
    if ((await state(conn)) === "valid") return { status: "exists", dropped_invalid: false, duration_ms: Date.now() - started }
    await dropInvalid()
    await conn.query(CREATE)
    const after = await state(conn)
    if (after !== "valid") {
      await dropInvalid()
      return { status: "failed", dropped_invalid: droppedInvalid, duration_ms: Date.now() - started, error: `index is ${after} after build` }
    }
    return { status: "created", dropped_invalid: droppedInvalid, duration_ms: Date.now() - started }
  } catch (e: any) {
    try { await dropInvalid() } catch { /* reported below; the next run retries the drop */ }
    return { status: "failed", dropped_invalid: droppedInvalid, duration_ms: Date.now() - started, error: String(e?.message ?? e).slice(0, 200) }
  } finally {
    try {
      await conn.query("reset lock_timeout")
      await conn.query("reset statement_timeout")
    } catch { /* the connection is released either way */ }
  }
}

/** Acquires one pool connection from the container's Postgres client, builds the index, releases the connection. */
export async function ensureAuditLogCreatedAtIndex(c: any, o?: { lockTimeoutMs?: number; statementTimeoutMs?: number }): Promise<IndexOutcome> {
  const knex = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const conn = await knex.client.acquireConnection()
  try {
    return await ensureIndexOn(conn, o)
  } finally {
    await knex.client.releaseConnection(conn)
  }
}
