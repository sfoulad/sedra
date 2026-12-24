import { createHash } from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { FouladError } from "../errors"
import { withOrderCreditLock } from "../order-credit-lock"
import { erpEligible, erpSyncEnabled } from "./outbox"
import { erpContractViolation } from "./events"
import { standaloneRefundEnabled } from "./external-refund-event"
import { inventoryEmitterEnabled } from "./inventory-movement"
import { HELD_NOT_DEPLOYED } from "./inventory-wire"
import { CANCEL_AMOUNT_WIRE_CONFIRMED, HELD_CANCEL_AMOUNT } from "./cancel-correction"
import { HELD_CREDIT_EXCEEDS } from "./return-cap"
import { revalidateForRelease, type RevalidateVerdict } from "./release-revalidate"
import { HELD_CREDIT_NOTE_OPEN, assessCreditNoteHold } from "./credit-note-hold"
import { creditNoteReleaseGuard } from "./credit-note-hold"
import { HELD_PROCUREMENT_UNCONFIRMED, procurementEnabled } from "./purchase-order-contract"
import { INVENTORY_RELEASE_TYPES, RELEASE_ALLOWLIST_ENV, parseReleaseAllowlist, type ReleaseAllowlist } from "./release-allowlist"

/**
 * Release of held ERP outbox events (status `held` -> `pending`) once the ERP has confirmed the wire contract of the fact.
 *
 * Held rows are recorded but never delivered (the delivery job picks only `pending`). Nothing here runs by itself: no job, subscriber
 * or hook calls it. A person with platform administration rights asks for it through the approval-gated capability
 * `accounting.release_held`. A row is released only when ALL hold:
 *  (a) the per-release allowlist (SEDRA_ERP_RELEASE_HELD_ALLOWLIST, release-allowlist.ts) maps the row's hold reason to a set of event
 *      types that contains the row's type. Unset or empty: every call is refused, in the preview and in the handler. Naming a reason
 *      never releases a type outside its set;
 *  (b) the erp_sync gate is on and the business is eligible (no gate is ever changed here);
 *  (c) the emitter flag of the row's family is on: SEDRA_ERP_STANDALONE_REFUND for a standalone refund hold (payment.refunded under
 *      erp_not_deployed), SEDRA_ERP_INVENTORY_EMITTER for inventory rows. A flag that is off keeps its rows held;
 *      Booking rows (erp_booking_unconfirmed) are not releasable at all: the reason is outside the catalogue until booking readiness has its own gate.
 *      Held purchase orders (erp_procurement_unconfirmed: the five purchase_order.* types and a supplier bill that names an order) need
 *      SEDRA_ERP_PROCUREMENT on as well, a meta.procurement marker, and every one of their dependencies to be released in the same call
 *      or already pending, sent or applied (a missing, dead-lettered or skipped dependency refuses the row), so the chain
 *      create, open, update, receive, linked bill is released in dependency order, all or none, and a pending row never waits for a held one;
 *  (d) meta.releasable is not false (inventory rows need it to be true); there is no fallback to meta.held_reason and no rebuild;
 *  (e) the STORED payload still passes erpContractViolation and carries the row's event id and type;
 *  (e2) a credit-note hold (erp_credit_note_open) is eligible only by LIVE state: a related payment.refunded of the same order and tenant was applied after
 *      the hold opened and none is still waiting or dead-lettered (credit-note-hold.ts); the stored meta flag is display only. In the handler this is judged
 *      under the order's credit lock on the release transaction, the related refund rows stay locked FOR SHARE until commit, and it is judged again
 *      with the final re-check before the writes;
 *  (f) none of its `depends_on` rows is still held (a dependency released in the same call counts as released), and an
 *      inventory.reversed row waits for its original;
 *  (g) REVALIDATION (release-revalidate.ts) of every row that passed (a)-(f), in release order, from LIVE reads: the order and the invoice
 *      are live and the tenant's own, a credit (return, refund, cancellation) is still within what is creditable now (credits recorded
 *      since the hold count; of two held credits that together exceed the invoice the earlier one wins), its date is not in a filed VAT period,
 *      and a partial cancellation still equals the remaining correction. A row that fails stays exactly as stored (payload, depends_on,
 *      event_id, status, reason: nothing is written for it) and is reported as blocked_revalidation with the reason (credit_exceeds_outstanding,
 *      amount_changed, closed_period, invoice_missing, order_not_found); its dependents stay held (dependency_blocked). In the handler the reads
 *      run in the same transaction as the row locks, and the verdict of every released row (with the amounts it was judged on) is part of
 *      the digest, so an approval is void once the live state moves.
 *
 * Approval is bound to the EXACT previewed event ids. A discovery preview (no event_ids) returns the ordered ids and a digest over
 * tenant, ids, type, status, reason and a hash of each stored event. A request that carries event_ids and digest is verified again
 * in the preview and, under row locks, again in the handler: if the set that would be released is not exactly those ids, or any
 * of their stored events changed, the call is refused and nothing is written. Rows that became held after the preview are never
 * released by it. A request without event_ids and digest is never executed.
 *
 * Payloads are immutable here. The one write is a statement guarded by `status = 'held' and last_error_reason = <read> and type = <read>
 * and payload = <read>::jsonb` that sets status, attempts, next_attempt_at, last_error_reason and meta only. Rows that are not
 * releasable are not touched at all (no release_blocked note either); they are reported in the result. Only `held` rows are ever
 * selected: skipped rows (pre_ledger, reconciliation_required, closed_period) are never released here. An amount-aware cancellation (#389)
 * is a `held` row with the exact event in its payload (reason erp_amount_cancel_unconfirmed) and is releasable only once
 * CANCEL_AMOUNT_WIRE_CONFIRMED is true (its own gate in rowRefusal, on top of the payload re-validation). Rows of the legacy shapes (wire_unconfirmed, a stub payload, no
 * meta.releasable) are refused as well: they need their own approved correction, never an implicit rebuild.
 */
const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export const RELEASE_LIMIT_DEFAULT = 100
export const RELEASE_LIMIT_MAX = 500
const SCAN_PAGE = 200
const SCAN_MAX = 2000

export type ReleaseHeldInput = {
  tenantId: string
  /** Hold reasons the caller names. Required and non-empty; the allowlist decides what each may release. */
  reasons: string[]
  /** Optional outbox event types to narrow to (always inside the allowlist). */
  types?: string[]
  limit?: number
  /** The exact ids of the preview this call executes, with the preview's digest. Both or neither. */
  eventIds?: string[]
  digest?: string
  dryRun?: boolean
  /** Who asked (user id), kept in meta.released for support. */
  by?: string | null
  env?: NodeJS.ProcessEnv
  now?: Date
}
export type ReasonCounts = { held: number; released: number; blocked_contract: number; blocked_dependency: number; blocked_tenant: number; blocked_not_releasable: number; blocked_not_allowlisted: number; blocked_revalidation: number }
export type ReleaseHeldResult = {
  skipped?: string
  dry_run: boolean
  /** discover: candidates found now; verify: the call carried the ids and digest of a preview. */
  mode: "discover" | "verify"
  /** Per hold reason: rows examined and the outcome (in a dry run `released` means "would release"). */
  by_reason: Record<string, ReasonCounts>
  released: number
  /** The ordered ids that are (or, in a dry run, would be) released, dependency first. */
  event_ids: string[]
  /** Digest to pass back with event_ids to bind an approval to exactly this set. */
  digest: string
  /** Rows that stay held with the reason (never more than 50 listed). */
  blocked: { event_id: string; reason: string; detail: string }[]
  /** The revalidation verdict of every row that reached it (blocked ones included), in release order. For the released rows it is bound into the digest. */
  revalidation: Revalidation[]
}
export type Revalidation = { event_id: string; ok: boolean; reason?: string; detail: string; stored?: string; outstanding?: string }

export const holdReasonOf = (row: any): string | null => (typeof row?.last_error_reason === "string" && row.last_error_reason) || null
/** A hold row: `held` only. Skipped rows are never releasable here. */
export const isHoldRow = (row: any): boolean => row?.status === "held"
const isInventoryType = (type: unknown): boolean => (INVENTORY_RELEASE_TYPES as readonly string[]).includes(type as string)
const isInventoryRow = (row: any): boolean => isInventoryType(row?.type) || !!row?.meta?.inventory_movement
const depsOf = (row: any): string[] => (Array.isArray(row?.depends_on) ? row.depends_on.filter((d: unknown) => typeof d === "string") : [])

const canon = (v: any): any => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v)
const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(canon(v))).digest("hex")
/** A credit-note hold also binds the live assessment (the related refunds that resolved it). The digest binds the released rows (stored event) AND the revalidation outcome each was judged on (verdict, stored amount, outstanding credit). */
const digestOf = (tenantId: string, rows: any[], verdicts: Revalidation[] = []) => {
  const by = new Map(verdicts.map((v) => [v.event_id, v]))
  return sha({ tenant: tenantId, items: rows.map((r) => { const v = by.get(r.event_id); return [r.event_id, r.type, r.status, r.last_error_reason ?? null, sha(r.payload ?? null), v ? [v.ok, v.reason ?? null, v.detail, v.stored ?? null, v.outstanding ?? null] : null, ...(r.__resolved_by ? [r.__resolved_by] : [])] }) })
}

const refuse = (code: "forbidden" | "conflict" | "invalid_input", reason: string, message: string, extra: Record<string, unknown> = {}) => new FouladError(code, message, { reason, ...extra })

/** The allowlist the call may use: the env allowlist narrowed to the reasons and types named. Refuses when nothing is left. */
function effectiveAllowlist(input: ReleaseHeldInput, env: NodeJS.ProcessEnv): ReleaseAllowlist {
  const reasons = [...new Set((input.reasons ?? []).filter((r) => typeof r === "string" && r.trim()))]
  if (!reasons.length) throw refuse("invalid_input", "release_reasons_required", "reasons must name at least one hold reason (there is no default)")
  const { allow } = parseReleaseAllowlist(env)
  if (!Object.keys(allow).length) throw refuse("forbidden", "release_allowlist_empty", `Releasing held ERP events is switched off: ${RELEASE_ALLOWLIST_ENV} is unset or lists nothing the code can release.`)
  const out: ReleaseAllowlist = {}
  for (const r of reasons) {
    const types = (allow[r] ?? []).filter((t) => !input.types?.length || input.types.includes(t))
    if (types.length) out[r] = types
  }
  if (!Object.keys(out).length) throw refuse("forbidden", "release_not_allowlisted", "None of the named hold reasons (and types) is on the release allowlist.", { reasons })
  return out
}

const BOOKING_HOLD_REASON = "erp_booking_unconfirmed"

/** Row-level rules that need no other row. Returns the blocking detail, or null. */
function rowRefusal(row: any, allow: ReleaseAllowlist, env: NodeJS.ProcessEnv): { detail: string; kind: "allowlist" | "releasable" } | null {
  if (!isHoldRow(row)) return { detail: "not_held", kind: "allowlist" }
  const reason = holdReasonOf(row)
  if (!reason) return { detail: "no_hold_reason", kind: "allowlist" }
  // Booking holds are never released until the booking mapping has its own enable flag, even if a future catalogue lists the reason.
  if (reason === BOOKING_HOLD_REASON) return { detail: "booking_release_not_enabled", kind: "releasable" }
  if (!allow[reason]) return { detail: "reason_not_allowlisted", kind: "allowlist" }
  if (!allow[reason].includes(row.type)) return { detail: "type_not_allowlisted", kind: "allowlist" }
  if (row.meta?.releasable === false) return { detail: "not_releasable", kind: "releasable" }
  if (isInventoryRow(row)) {
    if (row.meta?.releasable !== true || !row.meta?.inventory_movement) return { detail: "not_releasable", kind: "releasable" }
    if (!inventoryEmitterEnabled(env)) return { detail: "inventory_emitter_off", kind: "releasable" }
  } else if (reason === HELD_NOT_DEPLOYED && row.type === "payment.refunded") {
    if (!standaloneRefundEnabled(env)) return { detail: "standalone_refund_flag_off", kind: "releasable" }
  } else if (reason === HELD_CANCEL_AMOUNT) {
    // An amount-aware cancellation is releasable only once ERP has confirmed credit_amount + tax_lines (the contract mirror accepts them
    // then); until then it stays held with this reason, whatever the allowlist says. The stored event must carry both fields.
    if (!CANCEL_AMOUNT_WIRE_CONFIRMED) return { detail: "cancel_amount_wire_unconfirmed", kind: "releasable" }
    if (row.payload?.credit_amount === undefined || row.payload?.tax_lines === undefined) return { detail: "not_an_amount_cancel", kind: "releasable" }
  } else if (reason === HELD_CREDIT_NOTE_OPEN) {
    // The event is the one ERP refused (kept as built); the live related-refund check runs in planRelease, where the database is available.
    if (row.type !== "order.cancelled" || !row.meta?.erp_hold || row.meta.erp_hold.original_event_id !== row.event_id) return { detail: "not_releasable", kind: "releasable" }
  } else if (reason === HELD_PROCUREMENT_UNCONFIRMED) {
    if (!procurementEnabled(env)) return { detail: "procurement_flag_off", kind: "releasable" }
    if (!row.meta?.procurement || typeof row.meta.procurement !== "object") return { detail: "not_a_procurement_row", kind: "releasable" }
    if (row.type === "purchase.invoiced" && !row.payload?.purchase_order_event_id) return { detail: "not_a_linked_bill", kind: "releasable" }
  } else if (reason === HELD_NOT_DEPLOYED) return { detail: "type_not_allowlisted", kind: "allowlist" }
  return null
}

const byAge = (a: any, b: any) => (new Date(a.created_at).getTime() - new Date(b.created_at).getTime()) || String(a.id).localeCompare(String(b.id))

type Plan = { ordered: any[]; digest: string; blocked: ReleaseHeldResult["blocked"]; by_reason: ReleaseHeldResult["by_reason"]; revalidation: Revalidation[] }

/**
 * Read-only: which rows would be released, in dependency order. Used by the preview, by the verification and under lock by the handler.
 * The bound rows are locked FOR UPDATE by the handler before this runs; dependency and original rows are read through the module
 * service, outside that transaction, so they are only as fresh as the read. That is safe because a dependency can only move out of
 * `held` by this same capability (approval-gated, one at a time) and the digest covers every released row. */
async function planRelease(c: any, input: ReleaseHeldInput, allow: ReleaseAllowlist, env: NodeJS.ProcessEnv, limit: number, trx?: any): Promise<Plan> {
  const tenantId = input.tenantId
  const by_reason: Plan["by_reason"] = {}
  const counts = (r: string) => (by_reason[r] ??= { held: 0, released: 0, blocked_contract: 0, blocked_dependency: 0, blocked_tenant: 0, blocked_not_releasable: 0, blocked_not_allowlisted: 0, blocked_revalidation: 0 })
  const blocked: Plan["blocked"] = []
  const block = (row: any, reason: string, detail: string) => { if (blocked.length < 50) blocked.push({ event_id: row.event_id, reason, detail }) }

  // Load rows: the bound ids, or (discovery) the held rows of the allowlisted reasons and types, scanned in pages until `limit` usable rows.
  let loaded: any[] = []
  if (input.eventIds?.length) {
    loaded = (await svc(c).listErpOutboxEvents({ tenant_id: tenantId, event_id: input.eventIds }, { take: input.eventIds.length + 1 })).filter((r: any) => r.tenant_id === tenantId)
    for (const id of input.eventIds) if (!loaded.some((r) => r.event_id === id)) block({ event_id: id }, "unknown", "not_found")
  } else {
    for (const [reason, types] of Object.entries(allow)) {
      let usable = 0
      for (let skip = 0; skip < SCAN_MAX && usable < limit; skip += SCAN_PAGE) {
        const page: any[] = await svc(c).listErpOutboxEvents({ tenant_id: tenantId, status: ["held"], last_error_reason: reason, type: types }, { take: SCAN_PAGE, skip, order: { created_at: "ASC" } })
        for (const r of page) { loaded.push(r); if (!rowRefusal(r, allow, env)) usable++ }
        if (page.length < SCAN_PAGE) break
      }
    }
    loaded.sort(byAge)
  }

  const passingShape: any[] = []
  for (const row of loaded.sort(byAge)) {
    const reason = holdReasonOf(row) ?? "unknown"
    counts(reason).held++
    const refusal = rowRefusal(row, allow, env)
    if (refusal) {
      counts(reason)[refusal.kind === "allowlist" ? "blocked_not_allowlisted" : "blocked_not_releasable"]++
      block(row, reason, refusal.detail)
      continue
    }
    if (!input.eventIds?.length && passingShape.length >= limit) break
    passingShape.push(row)
  }

  // (b) erp_sync on is checked by the caller; the business must be eligible.
  const eligible = passingShape.length ? (await erpEligible(c, tenantId, env)).ok : true
  const eligibleRows: any[] = []
  for (const row of passingShape) {
    if (!eligible) { counts(holdReasonOf(row)!).blocked_tenant++; block(row, holdReasonOf(row)!, "tenant_not_eligible"); continue }
    eligibleRows.push(row)
  }

  // (e) the stored payload must still pass the contract mirror.
  const passing: any[] = []
  for (const row of eligibleRows) {
    const reason = holdReasonOf(row)!
    const event = row.payload
    const violation = !event || typeof event !== "object" ? "no_event" : event.event_id !== row.event_id || event.type !== row.type ? "event_mismatch" : erpContractViolation(event)
    if (violation) { counts(reason).blocked_contract++; block(row, reason, `contract:${violation}`); continue }
    passing.push(row)
  }

  // (e2) a credit-note hold is released only while the live state still says its related refund was applied and nothing related waits (in the handler:
  // read on `trx` under the order lock, refund rows locked, and judged again immediately before the writes).
  const afterAssessment: any[] = []
  for (const row of passing) {
    if (holdReasonOf(row) !== HELD_CREDIT_NOTE_OPEN) { afterAssessment.push(row); continue }
    const a = await assessCreditNoteHold(c, row, { trx })
    if (!a.eligible) { counts(HELD_CREDIT_NOTE_OPEN).blocked_dependency++; block(row, HELD_CREDIT_NOTE_OPEN, `credit_note:${a.detail}`); continue }
    afterAssessment.push(Object.assign(row, { __resolved_by: a.resolved_by }))
  }
  passing.length = 0
  passing.push(...afterAssessment)

  // (f) dependencies: a row waits while any dependency is still held. A dependency released in this call counts as released.
  const heldDeps = new Set<string>()
  const need = [...new Set(passing.flatMap(depsOf))]
  if (need.length) {
    const found: any[] = await svc(c).listErpOutboxEvents({ tenant_id: tenantId, event_id: need, status: ["held"] }, { take: 1000 })
    for (const d of found) if (d.tenant_id === tenantId) heldDeps.add(d.event_id)
  }
  const originalOf = (row: any): string | null => (row.type === "inventory.reversed" && typeof row.payload?.original_event_id === "string" ? row.payload.original_event_id : null)
  const origState = new Map<string, "ok" | "held" | "bad">()
  for (const row of passing) {
    const o = originalOf(row)
    if (!o || origState.has(o)) continue
    const [orow] = await svc(c).listErpOutboxEvents({ tenant_id: tenantId, event_id: [o] }, { take: 1 })
    origState.set(o, !orow || orow.tenant_id !== tenantId || !isInventoryRow(orow) || orow.meta?.releasable !== true ? "bad"
      : ["pending", "applied"].includes(orow.status) ? "ok" : orow.status === "held" && orow.last_error_reason === HELD_NOT_DEPLOYED ? "held" : "bad")
  }
  // Procurement rows: a dependency that is neither held (and then released in this call) nor deliverable would strand the row.
  const unusableDep = new Set<string>()
  const procRows = passing.filter((r) => holdReasonOf(r) === HELD_PROCUREMENT_UNCONFIRMED)
  if (procRows.length) {
    const ids = [...new Set(procRows.flatMap(depsOf))]
    const found: any[] = ids.length ? await svc(c).listErpOutboxEvents({ tenant_id: tenantId, event_id: ids }, { take: ids.length + 1 }) : []
    const byId = new Map<string, any>(found.filter((d) => d.tenant_id === tenantId).map((d) => [d.event_id, d]))
    for (const r of procRows) if (depsOf(r).some((d) => !["held", "pending", "sent", "applied"].includes(byId.get(d)?.status))) unusableDep.add(r.event_id)
  }
  const releasing = new Map<string, any>()
  const originalOk = (row: any) => { const o = originalOf(row); if (!o) return true; const st = origState.get(o); return st === "ok" || (st === "held" && releasing.has(o)) }
  let progress = true
  while (progress) {
    progress = false
    for (const row of passing) {
      if (releasing.has(row.event_id)) continue
      if (unusableDep.has(row.event_id) || depsOf(row).some((d) => heldDeps.has(d) && !releasing.has(d)) || !originalOk(row)) continue
      releasing.set(row.event_id, row)
      progress = true
    }
  }
  for (const row of passing) {
    if (releasing.has(row.event_id)) continue
    const reason = holdReasonOf(row)!
    counts(reason).blocked_dependency++
    block(row, reason, unusableDep.has(row.event_id) ? "dependency_unusable" : originalOf(row) && !originalOk(row) ? "original_not_released" : "dependency_held")
  }
  // (g) revalidate every row that would be released, in release order, from live reads (inside the handler's transaction when `trx` is given).
  // A row's prior credits are every stored credit except itself and the held credits created after it (priorCredits): the first of two held
  // credits that together exceed the invoice stays valid. A blocked row is never written, and its dependents are blocked with it.
  const rejected = new Set<string>()
  const revalidation: Revalidation[] = []
  const ordered: any[] = []
  for (const row of releasing.values()) {
    const reason = holdReasonOf(row)!
    if (depsOf(row).some((d) => rejected.has(d))) {
      rejected.add(row.event_id)
      counts(reason).blocked_dependency++
      block(row, reason, "dependency_blocked")
      continue
    }
    const v: RevalidateVerdict = await revalidateForRelease(c, tenantId, row.payload, { trx, after: { created_at: row.created_at, id: row.id }, postedBasis: holdReasonOf(row) === HELD_CREDIT_EXCEEDS })
    revalidation.push({ event_id: row.event_id, ok: v.ok, ...(v.reason ? { reason: v.reason } : {}), detail: v.detail, ...(v.stored !== undefined ? { stored: v.stored } : {}), ...(v.outstanding !== undefined ? { outstanding: v.outstanding } : {}) })
    if (!v.ok) { rejected.add(row.event_id); counts(reason).blocked_revalidation++; block(row, reason, `revalidate:${v.detail}`); continue }
    ordered.push(row)
  }
  for (const r of ordered) counts(holdReasonOf(r)!).released++
  return { ordered, digest: digestOf(tenantId, ordered, revalidation), blocked, by_reason, revalidation }
}

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])
const drift = (detail: Record<string, unknown>) => refuse("conflict", "release_set_changed", "The held events changed since the preview: what would be released is no longer exactly the approved list. Nothing was released; preview again and re-approve.", detail)

export async function releaseHeldEvents(c: any, input: ReleaseHeldInput): Promise<ReleaseHeldResult> {
  const env = input.env ?? process.env
  const dry = !!input.dryRun
  if (!input.tenantId) throw refuse("invalid_input", "release_tenant_required", "release_held is tenant-scoped")
  const allow = effectiveAllowlist(input, env)            // fail-closed, shared by the preview and the handler
  const bound = !!(input.eventIds?.length || input.digest)
  if (bound && (!input.eventIds?.length || !input.digest)) throw refuse("invalid_input", "release_binding_incomplete", "event_ids and digest must be given together")
  if (!dry && !bound) throw refuse("invalid_input", "release_not_bound_to_preview", "Releasing requires the event_ids and digest of a preview (run a dry run first); a request without them is never executed.")
  const eventIds = bound ? [...new Set(input.eventIds)] : undefined
  const mode = bound ? "verify" : "discover"
  const empty: ReleaseHeldResult = { dry_run: dry, mode, by_reason: {}, released: 0, event_ids: [], digest: digestOf(input.tenantId, []), blocked: [], revalidation: [] }
  if (!erpSyncEnabled(env)) return { ...empty, skipped: "erp_sync_off" }
  const limit = Math.min(RELEASE_LIMIT_MAX, Math.max(1, Math.floor(input.limit ?? RELEASE_LIMIT_DEFAULT)))
  const base = { ...input, eventIds }

  const verify = (p: Plan) => {
    if (!eventIds) return
    if (p.digest !== input.digest || !sameIds([...p.ordered.map((r) => r.event_id)].sort(), [...eventIds].sort()))
      throw drift({ approved: eventIds.length, would_release: p.ordered.length, blocked: p.blocked.slice(0, 10) })
  }

  if (dry) {
    const p = await planRelease(c, base, allow, env, limit)
    verify(p)
    return { ...empty, by_reason: p.by_reason, released: p.ordered.length, event_ids: p.ordered.map((r) => r.event_id), digest: p.digest, blocked: p.blocked, revalidation: p.revalidation }
  }

  const at = (input.now ?? new Date()).toISOString()
  // Execution: lock the bound rows, plan again under the lock, refuse on any difference, then the guarded updates (all or none).
  return pg(c).transaction(async (trx: any) => {
    // The credit lock of every order the bound rows belong to is taken FIRST (sorted, on this transaction), then the row locks, then the plan
    // is made again: a credit of the same order (a refund, return or cancellation being enqueued) cannot interleave with the plan and the
    // writes. Same order as the emitters (advisory lock, then rows). Rows without an order id (inventory, master data) take no order lock.
    const { rows: owners } = await trx.raw(`select distinct payload->>'order_id' as order_id from foulad_erp_outbox where tenant_id = ? and event_id in (${eventIds!.map(() => "?").join(", ")}) and deleted_at is null`, [input.tenantId, ...eventIds!])
    const orderIds = owners.map((r: any) => r.order_id).filter((x: unknown): x is string => typeof x === "string" && !!x)
    return withOrderCreditLock(trx, input.tenantId, orderIds, async () => {
      await trx.raw(`select id from foulad_erp_outbox where tenant_id = ? and event_id in (${eventIds!.map(() => "?").join(", ")}) and deleted_at is null order by id for update`, [input.tenantId, ...eventIds!])
      const p = await planRelease(c, base, allow, env, limit, trx)   // the credit and period reads (revalidation, priorCredits) run in this transaction, inside the order lock and under the row locks
      verify(p)
      // Re-check the decisive facts (credit-note hold assessment, order, invoice, outstanding credit, filed period) of every row immediately before the writes, on the same
      // transaction and still under the order lock. Writers that take the lock are already serialised; this narrows the window for one that does
      // not (Medusa's own admin routes): a changed verdict voids the release (nothing is written, nothing is modified).
      for (const row of p.ordered) {
        if (holdReasonOf(row) === HELD_CREDIT_NOTE_OPEN) {
          const a = await assessCreditNoteHold(c, row, { trx })
          if (!a.eligible || !sameIds(a.resolved_by, row.__resolved_by)) throw drift({ approved: eventIds!.length, changed_row: row.event_id, recheck: `credit_note:${a.detail}` })
        }
        const was = p.revalidation.find((v) => v.event_id === row.event_id)
        const now = await revalidateForRelease(c, input.tenantId, row.payload, { trx, after: { created_at: row.created_at, id: row.id }, postedBasis: holdReasonOf(row) === HELD_CREDIT_EXCEEDS })
        if (!now.ok || now.detail !== was?.detail || now.stored !== was?.stored || now.outstanding !== was?.outstanding) throw drift({ approved: eventIds!.length, changed_row: row.event_id, recheck: now.detail })
      }
      const done: string[] = []
      for (const row of p.ordered) {
        const reason = holdReasonOf(row)!
        const meta = { ...(row.meta ?? {}), release_blocked: null, released: { from: reason, from_status: "held", at, by: input.by ?? null, digest: p.digest }, ...(reason === HELD_CREDIT_NOTE_OPEN && row.meta?.erp_hold ? { erp_hold: { ...row.meta.erp_hold, eligible: false, released_at: at, released_by: input.by ?? null } } : {}) }
        // A refund's stored settle delay is never shortened by a release. A credit-note-open hold has no such delay: its stored time is only the
        // delivery backoff that led to the hold, and an approved release is due now.
        const laterOf = reason === HELD_CREDIT_NOTE_OPEN ? "greatest(?::timestamptz, ?::timestamptz)" : "greatest(coalesce(next_attempt_at, ?::timestamptz), ?::timestamptz)"
        const guard = reason === HELD_CREDIT_NOTE_OPEN ? creditNoteReleaseGuard(row) : { sql: "", params: [] }   // the assessment again, in the writing statement
        // Guarded and payload-free: only a row still held for this reason, type and exact stored event moves, and the payload is never written.
        const { rows: out } = await trx.raw(
          `update foulad_erp_outbox set status = 'pending', attempts = 0, next_attempt_at = ${laterOf}, last_error_reason = null, meta = ?::jsonb, updated_at = now()
            where id = ? and tenant_id = ? and status = 'held' and last_error_reason = ? and type = ? and payload = ?::jsonb and deleted_at is null${guard.sql} returning event_id`,
          [input.now ?? new Date(), input.now ?? new Date(), JSON.stringify(meta), row.id, row.tenant_id, reason, row.type, JSON.stringify(row.payload), ...guard.params])
        if (!out?.length) throw drift({ approved: eventIds!.length, lost_row: row.event_id })
        done.push(row.event_id)
      }
      return { ...empty, by_reason: p.by_reason, released: done.length, event_ids: done, digest: p.digest, blocked: p.blocked, revalidation: p.revalidation }
    })
  })
}
