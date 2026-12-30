import { currencyDecimals } from "../money-precision"
import { ERP_NOT_READY } from "./client"

/**
 * Pure classification of ERP outbox rows that are failed or waiting (no database, no clock except the `now` passed in).
 *
 * Used by the read-only recovery report (recovery.ts) and by the per-event requeue (a row is requeued only when its cause is
 * `retryable`). A cause groups many reason codes: the report answers "what is wrong and who owns the fix", never "which customer".
 * Rows are read WITHOUT their payload text: only the id fields, the amount and the currency are taken (see SLIM_COLUMNS in recovery.ts),
 * so nothing here can carry a name, an address or a credential.
 */

export const RECOVERY_REPORT_VERSION = 1

export type CauseKey =
  | "erp_not_ready_exhausted" | "transient_exhausted" | "site_missing_exhausted"
  | "erp_rejected_422" | "erp_rejected_4xx" | "payload_mismatch" | "business_mismatch" | "not_eligible" | "unbuilt_event"
  | "held_erp_not_deployed" | "held_procurement_unconfirmed" | "held_booking_unconfirmed" | "held_no_wire_event" | "held_cancel_uncredited" | "held_other"
  | "skipped_closed_period" | "skipped_reconciliation_required" | "skipped_pre_ledger"
  | "waiting_erp_not_ready" | "waiting_registration_hold" | "waiting_provisioning" | "waiting_dependency_dead_letter" | "waiting_retrying" | "waiting_erp_sync_disabled" | "waiting_other"
  | "erp_negative_stock"
  | "acknowledged_unrecoverable" | "already_posted_at_erp" | "superseded_by_correction" | "superseded_replacement_missing"

export type Owner = "core" | "erp" | "owner_decision" | "infrastructure" | "none"
export type CauseInfo = {
  key: CauseKey
  label: string
  /** by_design: nothing is wrong (held pending a release approval, flag off, before the books started). defect: something must be fixed. */
  nature: "by_design" | "defect" | "transient" | "owner_decision"
  /** May a person requeue it with accounting.requeue_event (still subject to the revalidation at the moment of requeue)? */
  retryable: boolean
  /** Releasable through the existing accounting.release_held path (allowlist and flags decide per row). */
  release_path: boolean
  owner: Owner
  fix: string
  counted_by_sync_status: string
  counted_by_operations_failed: boolean
}

const C = (key: CauseKey, label: string, nature: CauseInfo["nature"], retryable: boolean, owner: Owner, fix: string, counted: string, opsFailed = false, release = false): CauseInfo =>
  ({ key, label, nature, retryable, release_path: release, owner, fix, counted_by_sync_status: counted, counted_by_operations_failed: opsFailed })

export const CAUSES: Record<CauseKey, CauseInfo> = {
  erp_not_ready_exhausted: C("erp_not_ready_exhausted", "ERP kept answering migration_not_ready for 7 days", "transient", true, "erp", "ERP finishes the site migration, then a person requeues each event (accounting.requeue_event).", "dead_letter", true),
  transient_exhausted: C("transient_exhausted", "Retryable delivery failure (network, 5xx, 401/423/429) exhausted its attempts", "transient", true, "infrastructure", "Confirm the ERP gateway is healthy, then requeue per event.", "dead_letter", true),
  site_missing_exhausted: C("site_missing_exhausted", "ERP site for the business not provisioned during the attempt window", "defect", true, "erp", "ERP provisions the site (business state ready), then requeue per event.", "dead_letter", true),
  erp_rejected_422: C("erp_rejected_422", "ERP rejected the contract (422): permanent business rejection", "defect", false, "erp", "Not retryable: the contract names recovery as a NEW event id after the cause is fixed. Decide per event (acknowledge as unrecoverable, or correct at source).", "dead_letter", true),
  erp_negative_stock: C("erp_negative_stock", "ERP holds less stock than the event moves (422 negative_stock): nothing posted", "defect", true, "owner_decision", "Record the real stock in accounting, dated on or before the event date (a supplier bill with the items; an opening count needs inventory accounting enabled), then send the same event again (accounting.retry_failed or requeue). Never invent a quantity or cost.", "dead_letter", true),
  erp_rejected_4xx: C("erp_rejected_4xx", "ERP refused the event (other 4xx: signature, auth, binding)", "defect", false, "erp", "Check the gateway signing and business binding with ERP; replaying the same event cannot change a permanent refusal.", "dead_letter", true),
  payload_mismatch: C("payload_mismatch", "Stored event does not match its row (or Core could not build it)", "defect", false, "core", "Use accounting.retry_failed to rebuild from source; never requeue an unbuilt event.", "dead_letter", true),
  business_mismatch: C("business_mismatch", "Row business id differs from the tenant's ledger id (isolation guard)", "defect", false, "core", "Investigate the binding before anything else; never requeue.", "dead_letter", true),
  not_eligible: C("not_eligible", "Business not eligible for ERP when delivery was attempted (flag off, not live, not in plan, not Bahrain)", "by_design", false, "owner_decision", "Activation restrictions stay in force; nothing is retried until the owner activates the business.", "dead_letter", true),
  unbuilt_event: C("unbuilt_event", "Event could not be built at enqueue (unsupported currency, no lines, invalid amount, marketplace)", "defect", false, "core", "Fix the source and rebuild with accounting.retry_failed; not requeueable.", "dead_letter", true),
  held_erp_not_deployed: C("held_erp_not_deployed", "Held: ERP wire not deployed for this event family", "by_design", false, "erp", "ERP deploys the wire; then accounting.release_held (allowlist, emitter flag, approval).", "held", false, true),
  held_procurement_unconfirmed: C("held_procurement_unconfirmed", "Held: procurement wire unconfirmed", "by_design", false, "owner_decision", "Release through accounting.release_held once ERP confirms and SEDRA_ERP_PROCUREMENT is approved.", "held", false, true),
  held_booking_unconfirmed: C("held_booking_unconfirmed", "Held: booking mapping not confirmed (never releasable yet)", "by_design", false, "owner_decision", "Needs its own default-OFF gate (owner decision 2026-12-22).", "held"),
  held_no_wire_event: C("held_no_wire_event", "Held: no ERP event exists for the movement, or a stub/legacy shape", "by_design", false, "core", "Needs its own approved correction; never released implicitly.", "held"),
  held_cancel_uncredited: C("held_cancel_uncredited", "Cancellation of an amended order: part of the invoice is not credited (never releasable)", "by_design", false, "owner_decision", "An accountant credits the remaining amount against the invoice in the ledger; the amounts are on the row.", "held_cancel_uncredited"),
  held_other: C("held_other", "Held for another recorded reason", "by_design", false, "owner_decision", "Read the reason code; the release allowlist decides.", "held"),
  skipped_closed_period: C("skipped_closed_period", "Dated inside a filed VAT period (kept, not sent)", "by_design", false, "owner_decision", "A person decides per fact (accountant: adjustment in the open period).", "held_closed_period"),
  skipped_reconciliation_required: C("skipped_reconciliation_required", "Refund/chargeback of a pre-ledger order paid inside the books period (kept for reconciliation)", "by_design", false, "owner_decision", "Reconcile in the bank reconciliation view.", "reconciliation_required"),
  skipped_pre_ledger: C("skipped_pre_ledger", "Order placed before the business's books started", "by_design", false, "none", "None: not a failure.", "skipped_pre_ledger"),
  waiting_erp_not_ready: C("waiting_erp_not_ready", "Waiting: ERP not ready (retrying with backoff, bounded at 7 days)", "transient", false, "erp", "Wait; surfaces as a dead letter after 7 days.", "pending"),
  waiting_registration_hold: C("waiting_registration_hold", "Waiting: VAT registration unknown for the event date", "owner_decision", false, "owner_decision", "Record the tax registration; held rows are released automatically.", "held_registration"),
  waiting_provisioning: C("waiting_provisioning", "Waiting: ERP site/ledger not provisioned yet", "defect", false, "erp", "Provision the ledger; rows deliver on their own.", "pending"),
  waiting_dependency_dead_letter: C("waiting_dependency_dead_letter", "Waiting: a dependency is dead-lettered", "defect", false, "core", "Recover the dependency first.", "blocked_by_dead_letter"),
  waiting_retrying: C("waiting_retrying", "Waiting: retrying after a transient answer", "transient", false, "infrastructure", "None unless it ages; then it becomes a dead letter.", "pending"),
  waiting_erp_sync_disabled: C("waiting_erp_sync_disabled", "Waiting: erp_sync switched off (rows put back untouched)", "by_design", false, "owner_decision", "Flag stays as the owner decided.", "pending"),
  waiting_other: C("waiting_other", "Waiting: pending or sent, stale or with an error", "transient", false, "core", "Look at the reason; the delivery job owns the retry.", "pending"),
  already_posted_at_erp: C("already_posted_at_erp", "ERP already holds the document (verified by event id); not re-sent", "by_design", false, "core", "Marked by a person with the ERP document reference in meta.recovery; the row status is unchanged.", "dead_letter"),
  superseded_by_correction: C("superseded_by_correction", "Period-blocked original already replaced by a live correction event (not a failure; never re-sent)", "by_design", false, "none", "None: the correction event carries the fact. Recovery refuses this row.", "dead_letter"),
  superseded_replacement_missing: C("superseded_replacement_missing", "Marked superseded but no live replacement exists (a claim without a replacement, or the replacement was skipped)", "defect", false, "core", "Re-run the correction (accounting.supersede_blocked) for this original; a person chooses the date. It restores the claim or creates the single replacement. Recovery refuses this row meanwhile.", "dead_letter"),
  acknowledged_unrecoverable: C("acknowledged_unrecoverable", "Acknowledged by a person as unrecoverable (row untouched)", "owner_decision", false, "none", "Recorded in meta.recovery; stays visible.", "dead_letter"),
}

export type SlimRow = {
  id?: string
  event_id: string
  tenant_id: string
  type: string
  status: string
  attempts: number
  last_error_reason: string | null
  last_http_status?: number | null
  created_at: string | Date
  next_attempt_at?: string | Date | null
  /** payload.event_id is present: the row holds a built ERP event. */
  built: boolean
  /** The first amount found (payload.amount, payload.total, meta.movement.amount, meta.core.expected_invoice_total) as stored. */
  amount?: unknown
  currency?: string | null
  /** meta.recovery.acknowledged is set. */
  acknowledged?: boolean
  posted_at_erp?: boolean
  /** meta.superseded_by (the correction event id) and whether that event exists as a row of the same business. */
  superseded_by?: string | null
  replacement_exists?: boolean
  /** The row waits for a dead-lettered dependency. */
  blocked_by_dead_letter?: boolean
  registration_hold?: boolean
}

const HELD_REASONS: Record<string, CauseKey> = {
  erp_not_deployed: "held_erp_not_deployed",
  erp_procurement_unconfirmed: "held_procurement_unconfirmed",
  erp_booking_unconfirmed: "held_booking_unconfirmed",
  erp_no_event_for_movement: "held_no_wire_event",
  wire_unconfirmed: "held_no_wire_event",
  cancel_remainder_uncredited: "held_cancel_uncredited",
}
const NOT_ELIGIBLE = new Set(["disabled", "unknown_tenant", "not_bahrain", "not_in_plan", "auto_provision_disabled", "not_live_business"])
const BUILD_FAILURES = new Set(["unsupported_currency", "no_lines", "invalid_amount", "invalid_input", "marketplace_unsupported"])
/** Dead-letter reasons that mean "a retry cannot change this" even though the delivery cap produced them. */
const exhaustedInner = (reason: string) => (reason.startsWith("retries_exhausted:") ? reason.slice("retries_exhausted:".length) : null)

/** The cause of a row that is failed or waiting; null for a healthy row (applied, or in flight without any error). */
export function causeOf(row: SlimRow, now: Date = new Date()): CauseInfo | null {
  const reason = row.last_error_reason ?? ""
  if (row.status === "applied") return null
  if (row.superseded_by && row.status === "failed_permanent") return row.replacement_exists ? CAUSES.superseded_by_correction : CAUSES.superseded_replacement_missing
  if (row.posted_at_erp && row.status === "failed_permanent") return CAUSES.already_posted_at_erp
  if (row.acknowledged && row.status === "failed_permanent") return CAUSES.acknowledged_unrecoverable
  if (row.status === "failed_permanent") {
    const inner = exhaustedInner(reason)
    if (!row.built || BUILD_FAILURES.has(reason)) return CAUSES.unbuilt_event
    if (inner !== null) {
      if (inner === `${ERP_NOT_READY}_7d` || inner === ERP_NOT_READY) return CAUSES.erp_not_ready_exhausted
      if (inner === "erp_site_missing") return CAUSES.site_missing_exhausted
      return CAUSES.transient_exhausted
    }
    if (reason === "payload_mismatch") return CAUSES.payload_mismatch
    if (reason === "business_mismatch") return CAUSES.business_mismatch
    if (NOT_ELIGIBLE.has(reason)) return CAUSES.not_eligible
    if (reason.startsWith("http_422") && reason.endsWith(":negative_stock")) return CAUSES.erp_negative_stock
    if (reason.startsWith("http_422")) return CAUSES.erp_rejected_422
    return CAUSES.erp_rejected_4xx
  }
  if (row.status === "held") return CAUSES[HELD_REASONS[reason] ?? "held_other"]
  if (row.status === "skipped") {
    if (reason === "closed_period") return CAUSES.skipped_closed_period
    if (reason === "reconciliation_required") return CAUSES.skipped_reconciliation_required
    return CAUSES.skipped_pre_ledger
  }
  // pending or sent
  if (row.registration_hold || reason.startsWith("registration_hold:")) return CAUSES.waiting_registration_hold
  if (row.blocked_by_dead_letter) return CAUSES.waiting_dependency_dead_letter
  if (reason === ERP_NOT_READY) return CAUSES.waiting_erp_not_ready
  if (reason === "erp_sync_disabled") return CAUSES.waiting_erp_sync_disabled
  if (reason === "erp_site_missing") return CAUSES.waiting_provisioning
  if (reason) return CAUSES.waiting_retrying
  const ageMs = now.getTime() - new Date(row.created_at).getTime()
  if (row.attempts > 0 || ageMs > 60 * 60_000) return CAUSES.waiting_other
  return null // in flight and healthy
}

/* ---------------------------------------------------------------- exact decimals (never floats across a sum) */

/** Units (integer string scaled by the currency's decimals) of a stored amount, or null when it is not an exact decimal of at most that precision. */
export function toUnits(raw: unknown, currency: string): bigint | null {
  const d = currencyDecimals(currency.toLowerCase())
  const s = typeof raw === "string" ? raw.trim() : typeof raw === "number" && Number.isFinite(raw) && !/e/i.test(String(raw)) ? String(raw) : ""
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s)
  if (!m) return null
  const frac = m[3] ?? ""
  if (frac.length > d) return /^0*$/.test(frac.slice(d)) ? BigInt(`${m[1]}${m[2]}${frac.slice(0, d).padEnd(d, "0")}`) : null
  return BigInt(`${m[1]}${m[2]}${frac.padEnd(d, "0")}`)
}
export function fromUnits(units: bigint, currency: string): string {
  const d = currencyDecimals(currency.toLowerCase())
  const neg = units < 0n
  const s = (neg ? -units : units).toString().padStart(d + 1, "0")
  return `${neg ? "-" : ""}${d ? `${s.slice(0, -d)}.${s.slice(-d)}` : s}`
}

/* ---------------------------------------------------------------- tenants */

export type TenantClass = "synthetic_qa" | "demo" | "real"
export type TenantLite = { id: string; handle?: string | null; status?: string | null; settings?: any }
const settingsOf = (t: TenantLite): Record<string, any> => {
  let s: any = t?.settings
  if (typeof s === "string") { try { s = JSON.parse(s) } catch { s = null } }
  return s && typeof s === "object" ? s : {}
}
/** Same rule as lib/foulad/test-business.ts (qa- handle or settings.test_business) and the production filters; demo data is its own class and never counts as real. */
export function tenantClassOf(t: TenantLite | null | undefined): TenantClass {
  if (!t) return "real"
  if (/^qa-/.test(String(t.handle ?? "")) || settingsOf(t).test_business === true) return "synthetic_qa"
  if (settingsOf(t).demo_data === true) return "demo"
  return "real"
}
/** A masked label: QA handles keep their prefix, a real business keeps two characters. Ids are the join key, never the name. */
export const maskHandle = (t: TenantLite | null | undefined): string => {
  const h = String(t?.handle ?? "")
  if (!h) return "unknown"
  return /^qa-/.test(h) ? h : `${h.slice(0, 2)}***`
}

/* ---------------------------------------------------------------- impact of one event type */

type Impact = { ledger: string; vat: "output_vat_not_posted" | "output_vat_reduction_not_posted" | "input_vat_not_posted" | "none"; gateway_settled: boolean | null }
const IMPACT: Record<string, Impact> = {
  "order.invoiced": { ledger: "sales invoice missing from the ledger (revenue and receivable not booked)", vat: "output_vat_not_posted", gateway_settled: null },
  "payment.captured": { ledger: "receipt missing from the ledger (cash/receivable not cleared)", vat: "none", gateway_settled: true },
  "deposit.received": { ledger: "booking deposit missing from the ledger", vat: "none", gateway_settled: true },
  "payout.settled": { ledger: "payout settlement missing from the ledger", vat: "none", gateway_settled: true },
  "payment.refunded": { ledger: "refund/credit note missing from the ledger", vat: "output_vat_reduction_not_posted", gateway_settled: true },
  "order.returned": { ledger: "return credit note missing from the ledger", vat: "output_vat_reduction_not_posted", gateway_settled: null },
  "order.cancelled": { ledger: "cancellation credit note missing from the ledger", vat: "output_vat_reduction_not_posted", gateway_settled: null },
  "chargeback.opened": { ledger: "chargeback and fee missing from the ledger", vat: "none", gateway_settled: true },
  "purchase.invoiced": { ledger: "supplier bill missing from the ledger", vat: "input_vat_not_posted", gateway_settled: null },
  "purchase.paid": { ledger: "supplier payment missing from the ledger", vat: "none", gateway_settled: null },
  "expense.recorded": { ledger: "expense missing from the ledger", vat: "input_vat_not_posted", gateway_settled: null },
}
export const impactOf = (type: string): Impact => IMPACT[type] ?? { ledger: "master data or non-monetary record not yet in the ledger", vat: "none", gateway_settled: null }

/* ---------------------------------------------------------------- the report */

const AGE_BUCKETS = ["lt_1d", "d1_7", "d7_30", "gt_30d"] as const
const ageBucket = (created: string | Date, now: Date) => {
  const d = (now.getTime() - new Date(created).getTime()) / 86_400_000
  return d < 1 ? "lt_1d" : d < 7 ? "d1_7" : d < 30 ? "d7_30" : "gt_30d"
}

type Bucket = { count: number; by_status: Record<string, number>; by_age: Record<string, number>; amounts: Record<string, string>; amount_unavailable: number; oldest_at: string | null; max_attempts: number }
const newBucket = (): Bucket => ({ count: 0, by_status: {}, by_age: Object.fromEntries(AGE_BUCKETS.map((k) => [k, 0])), amounts: {}, amount_unavailable: 0, oldest_at: null, max_attempts: 0 })

export type RecoveryReport = ReturnType<typeof buildRecoveryReport>

export function buildRecoveryReport(input: { rows: SlimRow[]; tenants: TenantLite[]; now?: Date; scope: { kind: "platform" | "tenant"; tenant_id?: string } }) {
  const now = input.now ?? new Date()
  const tenants = new Map(input.tenants.map((t) => [t.id, t]))
  const units = new Map<string, bigint>() // key -> sum, per currency
  const add = (b: Bucket, row: SlimRow, key: string) => {
    b.count++
    b.by_status[row.status] = (b.by_status[row.status] ?? 0) + 1
    b.by_age[ageBucket(row.created_at, now)]++
    b.max_attempts = Math.max(b.max_attempts, row.attempts ?? 0)
    const c = new Date(row.created_at).toISOString()
    if (!b.oldest_at || c < b.oldest_at) b.oldest_at = c
    const cur = String(row.currency || "BHD").toUpperCase()
    const u = toUnits(row.amount, cur)
    if (u === null) { b.amount_unavailable++; return }
    const k = `${key}|${cur}`
    units.set(k, (units.get(k) ?? 0n) + u)
    b.amounts[cur] = fromUnits(units.get(k)!, cur)
  }
  const total = newBucket()
  const byCause: Record<string, Bucket & { by_class: Record<string, number>; tenants: Set<string> }> = {}
  const byClass: Record<string, Bucket> = {}
  const byType: Record<string, Bucket> = {}
  const byTenant: Record<string, { tenant_id: string; label: string; class: TenantClass; total: Bucket; causes: Record<string, number>; by_type: Record<string, Bucket> }> = {}
  const byReason: Record<string, number> = {}
  let healthy = 0
  for (const row of input.rows) {
    const cause = causeOf(row, now)
    if (!cause) { healthy++; continue }
    const t = tenants.get(row.tenant_id)
    const cls = tenantClassOf(t)
    add(total, row, "total")
    const bc = (byCause[cause.key] ??= { ...newBucket(), by_class: {}, tenants: new Set<string>() })
    add(bc, row, `cause:${cause.key}`)
    bc.by_class[cls] = (bc.by_class[cls] ?? 0) + 1
    bc.tenants.add(row.tenant_id)
    add((byClass[cls] ??= newBucket()), row, `class:${cls}`)
    add((byType[row.type] ??= newBucket()), row, `type:${row.type}`)
    const bt = (byTenant[row.tenant_id] ??= { tenant_id: row.tenant_id, label: maskHandle(t), class: cls, total: newBucket(), causes: {}, by_type: {} })
    add(bt.total, row, `tenant:${row.tenant_id}`)
    add((bt.by_type[row.type] ??= newBucket()), row, `tenant:${row.tenant_id}:${row.type}`)
    bt.causes[cause.key] = (bt.causes[cause.key] ?? 0) + 1
    const rk = `${row.status}|${row.last_error_reason ?? "none"}`
    byReason[rk] = (byReason[rk] ?? 0) + 1
  }
  const real = byClass.real?.count ?? 0
  return {
    schema_version: RECOVERY_REPORT_VERSION,
    generated_at: now.toISOString(),
    scope: input.scope,
    read_only: true,
    notes: [
      "Amounts are exact decimal strings per currency; currencies are never added together; BHD has 3 decimals. A row without a readable amount is counted in amount_unavailable.",
      "Currency defaults to BHD (the ledger currency) when the event carries none.",
      "Tenant classes: synthetic_qa (qa- handle or settings.test_business), demo (settings.demo_data), real (everything else). Sandbox payment providers cannot be seen from the outbox; verify per real tenant before treating amounts as money.",
      "Skipped pre_ledger rows are by design and not failures; they are listed so the population is complete.",
    ],
    totals: { failed_or_waiting: total.count, healthy_in_flight_excluded: healthy, real: real, ...total },
    by_class: byClass,
    by_cause: Object.fromEntries(Object.entries(byCause).map(([k, v]) => [k, { ...CAUSES[k as CauseKey], ...v, tenants: v.tenants.size }])),
    by_status_reason: byReason,
    by_type: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, { ...v, impact: impactOf(k) }])),
    by_tenant: Object.values(byTenant).sort((a, b) => b.total.count - a.total.count),
  }
}
