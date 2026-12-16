import { ContainerRegistrationKeys, generateEntityId } from "@medusajs/framework/utils"
import { gateFromJson, withDefaults, type Control, type Totals } from "./control"

/**
 * Usage ledger and execution control storage. Reservation is atomic: totals are read and the reservation inserted
 * under one Postgres advisory lock, so two concurrent runs can never both pass a ceiling.
 */
export type RunRow = {
  id: string; tenant_id: string; period: string; purpose: string; assignment_id: string | null; specialist: string | null; trigger_type: string; trigger_id: string | null
  provider: string; simulated?: boolean; model: string; effort: string | null; status: string; reserved_usd_e4: number; actual_usd_e4: number | null
  input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; cache_write_tokens?: number | null
  runtime_ms?: number | null; request_id: string | null; provider_request_id?: string | null; stop_reason?: string | null; error?: string | null
}
export type NewRun = Omit<RunRow, "id" | "status" | "actual_usd_e4">
export type Usage = { used_usd_e4: number; reserved_usd_e4: number; runs: number; simulated_usd_e4: number; simulated_runs: number }
export type Settlement = Pick<RunRow, "status" | "actual_usd_e4"> & Partial<Pick<RunRow, "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens" | "runtime_ms" | "provider_request_id" | "stop_reason" | "error">>

export interface LedgerStore {
  control(): Promise<Control>
  suspend(reason: string): Promise<void>
  /** Records that a warning level was raised for the period; returns true the first time only. */
  warn(level: number, period: string): Promise<boolean>
  /** Totals of one pool: real runs (default) or simulated (fake provider) runs; the two never mix. */
  totals(period: string, tenantId: string, simulated?: boolean): Promise<Totals>
  /** Atomically: read totals, ask `decide`, insert the reservation if it says yes. */
  reserve<D extends { ok: boolean }>(run: NewRun, decide: (totals: Totals) => D): Promise<{ decision: D; run: RunRow | null }>
  markRunning(id: string): Promise<void>
  settle(id: string, s: Settlement): Promise<RunRow>
  /** Real spend of a business: settled actual cost and open reservations; simulated activity reported apart. */
  usage(period: string, tenantId: string): Promise<Usage>
  /**
   * Runs left reserved or running by a process that stopped (no settlement for `olderThanMs`) are closed as
   * `abandoned` and charged their full reservation (usage unknown: never under-count). They are not retried.
   */
  abandonStale(nowMs: number, olderThanMs: number): Promise<string[]>
}

/** Committed cost: actual cost of settled runs, the reservation of open ones (never under-counts). */
const COMMITTED_SQL = `coalesce(sum(case when status in ('reserved','running') then reserved_usd_e4 else coalesce(actual_usd_e4, reserved_usd_e4) end), 0)::bigint`

export class PgLedgerStore implements LedgerStore {
  constructor(private c: any) {}
  private get pg() { return this.c.resolve(ContainerRegistrationKeys.PG_CONNECTION) }

  async control(): Promise<Control> {
    const { rows } = await this.pg.raw(`select * from "foulad_ai_execution_control" where key = 'global' and deleted_at is null limit 1`)
    const base: Control = withDefaults(rows[0])
    // The platform build gate has its own row (key = 'office_build_gate'), so it needs no schema change.
    const g = await this.pg.raw(`select key, office_activations from "foulad_ai_execution_control" where key in ('office_build_gate', 'office_apple_confirmation') and deleted_at is null`)
    const by = Object.fromEntries((g.rows ?? []).map((r: any) => [r.key, r.office_activations]))
    return { ...base, office_build_gate: gateFromJson(by.office_build_gate), apple_confirmation: by.office_apple_confirmation?.apple ?? null }
  }
  async suspend(reason: string) {
    await this.pg.raw(`update "foulad_ai_execution_control" set suspended_at = coalesce(suspended_at, now()), suspended_reason = coalesce(suspended_reason, ?), version = version + 1, updated_at = now() where key = 'global'`, [reason])
  }
  async warn(level: number, period: string) {
    const { rows } = await this.pg.raw(`update "foulad_ai_execution_control" set warned_level = ?, warned_period = ?, updated_at = now() where key = 'global' and (warned_period is distinct from ? or coalesce(warned_level, 0) < ?) returning id`, [level, period, period, level])
    return rows.length > 0
  }
  private async totalsWith(q: any, period: string, tenantId: string, simulated = false): Promise<Totals> {
    const { rows } = await q.raw(`select ${COMMITTED_SQL} as platform, coalesce(sum(case when tenant_id = ? then (case when status in ('reserved','running') then reserved_usd_e4 else coalesce(actual_usd_e4, reserved_usd_e4) end) else 0 end), 0)::bigint as tenant from "foulad_ai_run" where period = ? and simulated = ? and deleted_at is null`, [tenantId, period, simulated])
    return { platform_committed_usd_e4: Number(rows[0]?.platform ?? 0), tenant_committed_usd_e4: Number(rows[0]?.tenant ?? 0) }
  }
  totals(period: string, tenantId: string, simulated = false) { return this.totalsWith(this.pg, period, tenantId, simulated) }
  async reserve<D extends { ok: boolean }>(run: NewRun, decide: (t: Totals) => D) {
    return this.pg.transaction(async (trx: any) => {
      await trx.raw(`select pg_advisory_xact_lock(hashtext('foulad_ai_ledger'))`)
      const decision = decide(await this.totalsWith(trx, run.period, run.tenant_id, !!run.simulated))
      if (!decision.ok) return { decision, run: null }
      const id = generateEntityId(undefined, "airun")
      const { rows } = await trx.raw(
        `insert into "foulad_ai_run" (id, tenant_id, period, purpose, assignment_id, specialist, trigger_type, trigger_id, provider, simulated, model, effort, status, reserved_usd_e4, request_id, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, now(), now()) returning *`,
        [id, run.tenant_id, run.period, run.purpose, run.assignment_id, run.specialist, run.trigger_type, run.trigger_id, run.provider, !!run.simulated, run.model, run.effort, run.reserved_usd_e4, run.request_id]
      )
      return { decision, run: rows[0] as RunRow }
    })
  }
  async markRunning(id: string) {
    await this.pg.raw(`update "foulad_ai_run" set status = 'running', updated_at = now() where id = ? and status = 'reserved'`, [id])
  }
  async settle(id: string, s: Settlement) {
    const cols = ["status", "actual_usd_e4", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "runtime_ms", "provider_request_id", "stop_reason", "error"] as const
    const set = cols.filter((k) => (s as any)[k] !== undefined)
    const { rows } = await this.pg.raw(
      `update "foulad_ai_run" set ${set.map((k) => `"${k}" = ?`).join(", ")}, settled_at = now(), updated_at = now() where id = ? and status in ('reserved','running') returning *`,
      [...set.map((k) => (s as any)[k]), id]
    )
    if (!rows[0]) throw Object.assign(new Error("Run already settled"), { code: "already_settled" })
    return rows[0] as RunRow
  }
  async abandonStale(nowMs: number, olderThanMs: number) {
    const { rows } = await this.pg.raw(`update "foulad_ai_run" set status = 'abandoned', actual_usd_e4 = reserved_usd_e4, error = 'process_stopped', settled_at = now(), updated_at = now() where status in ('reserved','running') and updated_at < ? returning id`, [new Date(nowMs - olderThanMs)])
    return rows.map((r: any) => r.id)
  }
  async usage(period: string, tenantId: string): Promise<Usage> {
    const { rows } = await this.pg.raw(
      `select coalesce(sum(case when simulated or status in ('reserved','running') then 0 else coalesce(actual_usd_e4, reserved_usd_e4) end), 0)::bigint as used,
              coalesce(sum(case when not simulated and status in ('reserved','running') then reserved_usd_e4 else 0 end), 0)::bigint as reserved,
              count(*) filter (where not simulated)::int as runs,
              coalesce(sum(case when simulated then (case when status in ('reserved','running') then reserved_usd_e4 else coalesce(actual_usd_e4, reserved_usd_e4) end) else 0 end), 0)::bigint as sim,
              count(*) filter (where simulated)::int as sim_runs
         from "foulad_ai_run" where period = ? and tenant_id = ? and deleted_at is null`, [period, tenantId])
    const r = rows[0] ?? {}
    return { used_usd_e4: Number(r.used ?? 0), reserved_usd_e4: Number(r.reserved ?? 0), runs: Number(r.runs ?? 0), simulated_usd_e4: Number(r.sim ?? 0), simulated_runs: Number(r.sim_runs ?? 0) }
  }

}

/** In-memory ledger for unit tests (same semantics; reservation is synchronous, so it is atomic too). */
export class MemoryLedgerStore implements LedgerStore {
  runs: RunRow[] = []
  ctl: Control
  private n = 0
  constructor(control: Partial<Control> = {}) { this.ctl = withDefaults(control) }
  async control() { return { ...this.ctl } }
  async suspend(reason: string) { if (!this.ctl.suspended_at) Object.assign(this.ctl, { suspended_at: new Date(), suspended_reason: reason }) }
  warnings: Array<{ level: number; period: string }> = []
  async warn(level: number, period: string) {
    if (this.ctl.warned_period === period && (this.ctl.warned_level ?? 0) >= level) return false
    Object.assign(this.ctl, { warned_level: level, warned_period: period })
    this.warnings.push({ level, period })
    return true
  }
  private committed = (r: RunRow) => (["reserved", "running"].includes(r.status) ? r.reserved_usd_e4 : r.actual_usd_e4 ?? r.reserved_usd_e4)
  async totals(period: string, tenantId: string, simulated = false) { return this.totalsSync(period, tenantId, simulated) }
  private totalsSync(period: string, tenantId: string, simulated = false): Totals {
    const p = this.runs.filter((r) => r.period === period && !!r.simulated === simulated)
    return { platform_committed_usd_e4: p.reduce((s, r) => s + this.committed(r), 0), tenant_committed_usd_e4: p.filter((r) => r.tenant_id === tenantId).reduce((s, r) => s + this.committed(r), 0) }
  }
  /** Serialises reservations like the advisory lock; the yield in between lets other callers interleave. */
  private lock: Promise<unknown> = Promise.resolve()
  touched = new Map<string, number>()
  async reserve<D extends { ok: boolean }>(run: NewRun, decide: (t: Totals) => D) {
    const next = this.lock.then(async () => {
      const totals = this.totalsSync(run.period, run.tenant_id, !!run.simulated)
      await new Promise((r) => setImmediate(r))
      const decision = decide(totals)
      if (!decision.ok) return { decision, run: null }
      const row: RunRow = { ...run, id: `airun_${++this.n}`, status: "reserved", actual_usd_e4: null }
      this.runs.push(row)
      this.touched.set(row.id, Date.now())
      return { decision, run: { ...row } }
    })
    this.lock = next.catch(() => undefined)
    return next
  }
  async abandonStale(nowMs: number, olderThanMs: number) {
    const ids: string[] = []
    for (const r of this.runs) if (["reserved", "running"].includes(r.status) && (this.touched.get(r.id) ?? 0) < nowMs - olderThanMs) { Object.assign(r, { status: "abandoned", actual_usd_e4: r.reserved_usd_e4, error: "process_stopped" }); ids.push(r.id) }
    return ids
  }
  async markRunning(id: string) { const r = this.runs.find((x) => x.id === id); if (r?.status === "reserved") { r.status = "running"; this.touched.set(id, Date.now()) } }
  async settle(id: string, s: Settlement) {
    const r = this.runs.find((x) => x.id === id)
    if (!r || !["reserved", "running"].includes(r.status)) throw Object.assign(new Error("Run already settled"), { code: "already_settled" })
    Object.assign(r, Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)))
    return { ...r }
  }
  async usage(period: string, tenantId: string): Promise<Usage> {
    const all = this.runs.filter((r) => r.period === period && r.tenant_id === tenantId)
    const rs = all.filter((r) => !r.simulated), sim = all.filter((r) => r.simulated)
    const open = (r: RunRow) => ["reserved", "running"].includes(r.status)
    return {
      used_usd_e4: rs.filter((r) => !open(r)).reduce((s, r) => s + this.committed(r), 0), reserved_usd_e4: rs.filter(open).reduce((s, r) => s + r.reserved_usd_e4, 0), runs: rs.length,
      simulated_usd_e4: sim.reduce((s, r) => s + this.committed(r), 0), simulated_runs: sim.length,
    }
  }

}
