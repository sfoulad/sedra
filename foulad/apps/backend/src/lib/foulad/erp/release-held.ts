import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { erpEligible, erpSyncEnabled } from "./outbox"
import { erpContractViolation } from "./events"

/**
 * Release of held ERP outbox events (status `held` -> `pending`) once the ERP has confirmed the wire contract of the fact.
 *
 * Held rows are recorded but never delivered (the delivery job picks only `pending`). Nothing here runs by itself: no job, subscriber
 * or hook calls it. A person with platform administration rights asks for it through the approval-gated capability
 * `accounting.release_held`, naming the hold reasons that the ERP has confirmed. A row is released only when ALL hold:
 *  (a) the erp_sync gate is on and the business is eligible (no gate is ever changed here);
 *  (b) the caller named the row's hold reason in `reasons` (an explicit allowlist, never a default; an empty list is refused);
 *  (c) the STORED payload still passes erpContractViolation (a row that fails stays held, with `meta.release_blocked` recording why);
 *  (d) none of its `depends_on` rows is still held (a dependency released in the same call counts as released).
 * The update is one guarded statement (`where status = 'held'`), so two concurrent or repeated calls release each row once. The event id,
 * payload and dependencies are untouched: delivery then behaves exactly as for any pending row (dependencies applied first, ERP
 * idempotent on event_id). Never deletes or edits a payload.
 */
const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export const RELEASE_LIMIT_DEFAULT = 100
export const RELEASE_LIMIT_MAX = 500

export type ReleaseHeldInput = {
  tenantId?: string
  /** Hold reasons (the row's last_error_reason) the ERP has confirmed. Required and non-empty: there is no default. */
  reasons: string[]
  /** Optional outbox event types to restrict to. */
  types?: string[]
  limit?: number
  dryRun?: boolean
  /** Who asked (user id), kept in meta.released for support. */
  by?: string | null
  env?: NodeJS.ProcessEnv
  now?: Date
}
export type ReasonCounts = { held: number; released: number; blocked_contract: number; blocked_dependency: number; blocked_tenant: number }
export type ReleaseHeldResult = {
  skipped?: string
  dry_run: boolean
  /** Per hold reason: rows examined and the outcome (in a dry run `released` means "would release"). */
  by_reason: Record<string, ReasonCounts>
  released: number
  event_ids: string[]
  /** Rows that stay held with the reason (never more than 50 listed). */
  blocked: { event_id: string; reason: string; detail: string }[]
}

export const holdReasonOf = (row: any): string | null => (typeof row?.last_error_reason === "string" && row.last_error_reason) || (typeof row?.meta?.held_reason === "string" && row.meta.held_reason) || null
const depsOf = (row: any): string[] => (Array.isArray(row?.depends_on) ? row.depends_on.filter((d: unknown) => typeof d === "string") : [])

export async function releaseHeldEvents(c: any, input: ReleaseHeldInput): Promise<ReleaseHeldResult> {
  const env = input.env ?? process.env
  const dry = !!input.dryRun
  const empty: ReleaseHeldResult = { dry_run: dry, by_reason: {}, released: 0, event_ids: [], blocked: [] }
  const reasons = [...new Set((input.reasons ?? []).filter((r) => typeof r === "string" && r.trim()))]
  if (!reasons.length) throw new Error("release_held: reasons must name at least one hold reason (no default allowlist)")
  if (!erpSyncEnabled(env)) return { ...empty, skipped: "erp_sync_off" }
  const limit = Math.min(RELEASE_LIMIT_MAX, Math.max(1, Math.floor(input.limit ?? RELEASE_LIMIT_DEFAULT)))
  const rows: any[] = await svc(c).listErpOutboxEvents(
    { status: "held", last_error_reason: reasons, ...(input.tenantId ? { tenant_id: input.tenantId } : {}), ...(input.types?.length ? { type: input.types } : {}) },
    { take: limit, order: { created_at: "ASC" } })
  const counts = (r: string) => (empty.by_reason[r] ??= { held: 0, released: 0, blocked_contract: 0, blocked_dependency: 0, blocked_tenant: 0 })
  for (const r of reasons) counts(r)
  const blocked = (row: any, reason: string, detail: string) => { if (empty.blocked.length < 50) empty.blocked.push({ event_id: row.event_id, reason, detail }) }

  // (a) per tenant: erp_sync on and the business eligible.
  const eligible = new Map<string, boolean>()
  const candidates: any[] = []
  for (const row of rows) {
    const reason = holdReasonOf(row)
    if (!reason || !reasons.includes(reason) || row.status !== "held") continue
    counts(reason).held++
    if (!eligible.has(row.tenant_id)) eligible.set(row.tenant_id, (await erpEligible(c, row.tenant_id, env)).ok)
    if (!eligible.get(row.tenant_id)) { counts(reason).blocked_tenant++; blocked(row, reason, "tenant_not_eligible"); continue }
    candidates.push(row)
  }

  // (c) the stored payload must still pass the contract mirror.
  const passing: any[] = []
  const blockedMeta: any[] = []
  for (const row of candidates) {
    const reason = holdReasonOf(row)!
    const violation = erpContractViolation(row.payload)
    if (violation) {
      counts(reason).blocked_contract++
      blocked(row, reason, `contract:${violation}`)
      if (row.meta?.release_blocked?.detail !== violation) blockedMeta.push({ id: row.id, meta: { ...(row.meta ?? {}), release_blocked: { detail: violation, at: (input.now ?? new Date()).toISOString() } } })
      continue
    }
    passing.push(row)
  }

  // (d) dependencies: a row waits while any dependency is still held. A dependency released in this call counts as released; one that is
  // missing from the outbox is not "held" (delivery already waits for it to be applied).
  const heldDeps = new Map<string, Set<string>>()   // tenant -> event ids currently held among the dependencies
  for (const row of passing) {
    const need = depsOf(row).filter((d) => !heldDeps.get(row.tenant_id)?.has(d))
    if (!need.length) continue
    const found: any[] = await svc(c).listErpOutboxEvents({ tenant_id: row.tenant_id, event_id: need, status: "held" }, { take: 500 })
    const set = heldDeps.get(row.tenant_id) ?? new Set<string>()
    for (const d of found) set.add(d.event_id)
    heldDeps.set(row.tenant_id, set)
  }
  const releasing = new Map<string, any>()
  let progress = true
  while (progress) {
    progress = false
    for (const row of passing) {
      if (releasing.has(row.event_id)) continue
      const stuck = depsOf(row).some((d) => heldDeps.get(row.tenant_id)?.has(d) && !releasing.has(d))
      if (stuck) continue
      releasing.set(row.event_id, row)
      progress = true
    }
  }
  for (const row of passing) {
    if (releasing.has(row.event_id)) continue
    const reason = holdReasonOf(row)!
    counts(reason).blocked_dependency++
    blocked(row, reason, "dependency_held")
  }

  const toRelease = passing.filter((r) => releasing.has(r.event_id))
  if (dry) {
    for (const r of toRelease) counts(holdReasonOf(r)!).released++
    return { ...empty, released: toRelease.length, event_ids: toRelease.map((r) => r.event_id) }
  }

  if (blockedMeta.length) await svc(c).updateErpOutboxEvents(blockedMeta)
  const at = (input.now ?? new Date()).toISOString()
  const done: string[] = []
  for (const row of toRelease) {
    const reason = holdReasonOf(row)!
    const meta = { ...(row.meta ?? {}), release_blocked: null, released: { from: reason, at, by: input.by ?? null } }
    // Guarded: only a row that is still held moves (a concurrent release or a retry changes nothing twice).
    const { rows: out } = await pg(c).raw(
      `update foulad_erp_outbox set status = 'pending', attempts = 0, next_attempt_at = ?, last_error_reason = null, meta = ?::jsonb, updated_at = now()
        where id = ? and tenant_id = ? and status = 'held' and deleted_at is null returning event_id`,
      [input.now ?? new Date(), JSON.stringify(meta), row.id, row.tenant_id])
    if (out?.length) { counts(reason).released++; done.push(row.event_id) }
  }
  return { ...empty, released: done.length, event_ids: done }
}
