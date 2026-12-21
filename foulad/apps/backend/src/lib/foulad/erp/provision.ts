import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { TENANT_MODULE } from "../../../modules/tenant"
import { erpBusinessOf, ensureErpBusiness, isBahrainBhdBusiness, isLiveMerchant, safeReason } from "./business"
import { ERP_RETRY_AFTER_PROVISION_CAP_MS, applyRetryAfter, elapsedAdjustedRetryAfter, erpGatewayConfig, provisionBusiness, provisionStatus, siteStatus, type ErpGatewayConfig, type ProvisionOutcome } from "./client"
import { buildProfile } from "./events"
import { emitProfileMaster, profileInputOf, seedMasterData } from "./master"
import { getPolicy } from "../onboarding/policy"
import { erpAutoProvisionEnabled, erpEligible, erpSyncEnabled, isErpTestBusiness } from "./outbox"
import { ledgerEntitlement, type ErpEntitlement } from "./entitlement"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

/**
 * Business provisioning for the ERP ledger (PR #10: sedra-erp-provisioner and the provisioning agent). Core asks, ERP
 * builds: Core never creates databases or sites.
 *
 * Trigger: a business with an ERP row in state `requested` (created by its first financial fact, or by the sweep for a
 * test business with `settings.erp_profile.auto_provision`). Each pass of the job moves one business one step:
 *
 *   requested  -- profile complete? POST /v1/provision {profile} --> provisioning   (ERP answers 202, or 200 when active)
 *   provisioning -- GET /v1/provision_status --> erp_step requested, db_ready, registered, configured, active
 *   active -- GET sedra_erp.api.status (the site must report this business id) --> ready, then master data is seeded
 *   a step that reports an error is continued by POSTing again (idempotent), with backoff; after PROVISION_MAX_FAILURES
 *   failed passes the business is `failed` (visible in accounting.sync_status; accounting.retry_failed requests it again).
 *
 * The merchant profile is the snapshot Core owns (business profile and its verified identity, VAT registration, tenant and
 * the structured branch address, see address.ts). Required by ERP: legal name, commercial registration number, street line,
 * city (and the VAT number of a VAT-registered business). A business without them is not sent anything: it stays `requested`
 * and reports `profile_incomplete:<fields>`, which accounting.setup_status tells the merchant in plain words; it is checked
 * again every PROFILE_WAIT_MS and at once when the merchant saves the missing detail (nudgeProvisioning). A test business can
 * supply them in `settings.erp_profile`. Only Bahrain and BHD are accepted by ERP (anything else is a 422 there). The logo is
 * not sent.
 *
 * ERP's provisioner is limited (150 businesses in total, 30 creations per hour, one at a time). Core therefore starts at most
 * PROVISION_STARTS_PER_PASS per pass, PROVISION_STARTS_PER_HOUR per hour and keeps PROVISION_MAX_CONCURRENT in flight; when the
 * provisioner answers that it is full (client.ts, kind capacity) nothing more is started for CAPACITY_PAUSE_MS, the business is
 * NOT counted as failed (it stays queued, the merchant sees "setting up") and the platform sees `capacity` in the job heartbeat.
 */
export const PROVISION_MAX_FAILURES = 8
export const PROVISION_BACKOFF_BASE_MS = 60_000
export const PROVISION_BACKOFF_MAX_MS = 30 * 60_000
export const PROFILE_WAIT_MS = 15 * 60_000
const POLL_MS = 20_000
/** Start budget under the provisioner's limits (30 creations per hour, one at a time). */
export const PROVISION_STARTS_PER_PASS = 1
export const PROVISION_STARTS_PER_HOUR = 20
export const PROVISION_MAX_CONCURRENT = 3
export const CAPACITY_PAUSE_MS = 30 * 60_000
export const RATE_LIMIT_PAUSE_MS = 10 * 60_000
/**
 * Core's own ceiling on ledgers ever started at ERP (rows with provision_started_at), below the provisioner's MAX_BUSINESSES
 * so Core never asks for more than the ERP database volume holds (measured about 105 MB per business). SEDRA_ERP_MAX_LEDGERS
 * overrides it (a positive integer). Only a business that was never started is held back; one already started may always
 * be resumed, since that creates nothing new at ERP.
 */
export const DEFAULT_MAX_LEDGERS = 25
export const maxLedgers = (env: NodeJS.ProcessEnv = process.env) => {
  const n = Number(String(env.SEDRA_ERP_MAX_LEDGERS ?? "").trim())
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_LEDGERS
}
/** Ledger requests (rows) the backfill creates per sweep pass (every 10 minutes): well under the provisioner's hourly limit. */
export const BACKFILL_PER_PASS = 3

/**
 * The limits above are defaults; each can be set on the server (a positive integer, anything else keeps the default):
 * SEDRA_ERP_STARTS_PER_PASS, SEDRA_ERP_STARTS_PER_HOUR, SEDRA_ERP_MAX_CONCURRENT, SEDRA_ERP_BACKFILL_PER_PASS and
 * SEDRA_ERP_MAX_LEDGERS. Every count they are checked against is read from the database on each pass (starts in the last
 * hour, in flight, ever started, an open capacity pause), so they hold across restarts; one pass runs at a time across all
 * workers (a Postgres advisory lock).
 */
const intEnv = (env: NodeJS.ProcessEnv, name: string, dflt: number) => {
  const n = Number(String(env[name] ?? "").trim())
  return Number.isInteger(n) && n > 0 ? n : dflt
}
export const provisionLimits = (env: NodeJS.ProcessEnv = process.env) => ({
  startsPerPass: intEnv(env, "SEDRA_ERP_STARTS_PER_PASS", PROVISION_STARTS_PER_PASS),
  startsPerHour: intEnv(env, "SEDRA_ERP_STARTS_PER_HOUR", PROVISION_STARTS_PER_HOUR),
  maxConcurrent: intEnv(env, "SEDRA_ERP_MAX_CONCURRENT", PROVISION_MAX_CONCURRENT),
  backfillPerPass: intEnv(env, "SEDRA_ERP_BACKFILL_PER_PASS", BACKFILL_PER_PASS),
  maxLedgers: maxLedgers(env),
})
/** Advisory lock key of the provisioning pass (one pass at a time across workers). */
const PROVISION_LOCK_KEY = 7_302_611_021

const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export type ProvisionSummary = { skipped?: string; paused?: number; considered: number; started: number; polled: number; ready: number; waiting_profile: number; failed: number; capacity: number; deferred: number; capacity_blocked?: "business_limit_reached" | "rate_limited"; ledger_cap_reached?: number }

/** In-process pause after the provisioner reported it is full or rate limiting: no start is attempted until then. */
let capacityBlock: { until: number; reason: "business_limit_reached" | "rate_limited" } | null = null
export const resetProvisionCapacityBlock = () => { capacityBlock = null }

export const provisionBackoffMs = (failures: number) => Math.min(PROVISION_BACKOFF_MAX_MS, PROVISION_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1))

/** Starts still allowed in this pass: per pass, per hour (rows started in the last hour) and in flight (state provisioning). */
async function startBudget(c: any, now: Date, perPass: number, lim: ReturnType<typeof provisionLimits>) {
  const hourAgo = new Date(now.getTime() - 3_600_000)
  const { rows: [n] } = await pg(c).raw(
    `select (count(*) filter (where provision_started_at >= ?))::int as last_hour,
            (count(*) filter (where state = 'provisioning'))::int as in_flight,
            (count(*) filter (where provision_started_at is not null))::int as ever_started,
            max(provision_next_at) filter (where last_error_reason in ('provision:business_limit_reached', 'provision:rate_limited') and provision_next_at > ?) as paused_until,
            (array_agg(last_error_reason order by provision_next_at desc) filter (where last_error_reason in ('provision:business_limit_reached', 'provision:rate_limited') and provision_next_at > ?))[1] as paused_reason
       from foulad_erp_business where deleted_at is null`, [hourAgo, now, now])
  // A capacity pause recorded on a row survives a restart or another worker: it is restored here.
  if (n?.paused_until && (!capacityBlock || capacityBlock.until < new Date(n.paused_until).getTime())) {
    capacityBlock = { until: new Date(n.paused_until).getTime(), reason: String(n.paused_reason).replace("provision:", "") as any }
  }
  return {
    left: Math.max(0, Math.min(perPass, lim.startsPerHour - (n?.last_hour ?? 0), lim.maxConcurrent - (n?.in_flight ?? 0))),
    newLedgersLeft: Math.max(0, lim.maxLedgers - (n?.ever_started ?? 0)),
  }
}

export type ProvisionDeps = {
  start?: (cfg: ErpGatewayConfig, business: string, profile: Record<string, unknown>, entitlement: ErpEntitlement) => Promise<ProvisionOutcome>
  /** Why the ledger is created (entitlement.ts); null: nothing is sent and the request waits. */
  entitlement?: (c: any, tenant: any) => Promise<ErpEntitlement | null>
  status?: (cfg: ErpGatewayConfig, business: string) => Promise<ProvisionOutcome>
  site?: typeof siteStatus
  seed?: typeof seedMasterData
}

/** One pass over the businesses that are requested or provisioning. Never throws for one business's failure. */
export async function provisionPass(c: any, opts: { env?: NodeJS.ProcessEnv; now?: Date; limit?: number; startsPerPass?: number; config?: ErpGatewayConfig | null; deps?: ProvisionDeps; /** Real clock in ms (default Date.now), to add the time a pass has run to a Retry-After hint. */ clock?: () => number } = {}): Promise<ProvisionSummary> {
  const env = opts.env ?? process.env
  const out: ProvisionSummary = { considered: 0, started: 0, polled: 0, ready: 0, waiting_profile: 0, failed: 0, capacity: 0, deferred: 0, paused: 0 }
  if (!erpSyncEnabled(env)) return { ...out, skipped: "disabled" }
  const cfg = opts.config === undefined ? erpGatewayConfig(env) : opts.config
  if (!cfg) return { ...out, skipped: "not_configured" }
  const now = opts.now ?? new Date()
  if (capacityBlock && capacityBlock.until <= now.getTime()) capacityBlock = null
  const lim = provisionLimits(env)
  const cap = lim.maxLedgers
  // One pass at a time across workers: the lock lives in a transaction held open for the pass; a second worker skips.
  return pg(c).transaction(async (trx: any) => {
    const { rows: [lock] } = await trx.raw(`select pg_try_advisory_xact_lock(?) as ok`, [PROVISION_LOCK_KEY])
    if (!lock?.ok) return { ...out, skipped: "locked" }
    // Read inside the lock, so a worker that waited never acts on a row the previous pass already moved on.
    // Only rows that are due: a row waiting for a profile detail or a backoff must not crowd out the others.
    const rows = await svc(c).listErpBusinesses(
      { state: ["requested", "provisioning"], $or: [{ provision_next_at: null }, { provision_next_at: { $lte: now } }] },
      { take: opts.limit ?? 25, order: { requested_at: "ASC" } })
    return runPass(c, rows, out, now, env, cfg, opts, lim, cap)
  })
}

async function runPass(c: any, rows: any[], out: ProvisionSummary, now: Date, env: NodeJS.ProcessEnv, cfg: ErpGatewayConfig, opts: { startsPerPass?: number; deps?: ProvisionDeps; clock?: () => number }, lim: ReturnType<typeof provisionLimits>, cap: number): Promise<ProvisionSummary> {
  const clock = opts.clock ?? Date.now
  const passStart = clock()
  const budget = await startBudget(c, now, opts.startsPerPass ?? lim.startsPerPass, lim)
  let capHeld = false
  for (const biz of rows) {
    out.considered += 1
    try {
      // A start is a creation at ERP: it needs budget (per pass, per hour, in flight) and no active pause. Polling never does.
      const r = await provisionOne(c, biz, cfg, now, env, opts.deps ?? {}, {
        canStart: () => {
          if (capacityBlock || budget.left <= 0) return false
          if (!biz.provision_started_at && budget.newLedgersLeft <= 0) { capHeld = true; return false }
          return true
        },
        spendStart: () => { budget.left -= 1; if (!biz.provision_started_at) budget.newLedgersLeft -= 1 },
        elapsedMs: () => clock() - passStart,
      })
      ;(out as any)[r] = ((out as any)[r] ?? 0) + 1
      // The merchant is told once when setup needs them (waiting_for_details, failed) and the item is cleared when it moves on.
      await require("./notice").syncSetupNotice(c, biz.tenant_id, env, now)
    } catch {
      c.resolve?.("logger")?.warn?.(`[erp] provisioning pass failed for ${biz.erp_business_id}`)
    }
  }
  if (capacityBlock) out.capacity_blocked = capacityBlock.reason
  if (capHeld) {
    out.ledger_cap_reached = cap
    c.resolve?.("logger")?.warn?.(`[erp] ledger cap reached (${cap}); new ledgers wait until SEDRA_ERP_MAX_LEDGERS is raised with ERP capacity`)
  }
  return out
}

type Step = "started" | "polled" | "ready" | "waiting_profile" | "failed" | "capacity" | "deferred" | "paused"

async function provisionOne(c: any, biz: any, cfg: ErpGatewayConfig, now: Date, env: NodeJS.ProcessEnv, deps: ProvisionDeps, hooks: { canStart: () => boolean; spendStart: () => void; elapsedMs?: () => number } = { canStart: () => true, spendStart: () => undefined }): Promise<Step> {
  const gate = await erpEligible(c, biz.tenant_id, env)
  // Flag off: nothing is sent; the row waits as it is. A business with a ledger row is always eligible (outbox.ts erpEligible).
  if (!gate.ok) return "waiting_profile"
  const start = deps.start ?? ((cf, b, p, e) => provisionBusiness(cf, b, p, { entitlement: e }))
  const status = deps.status ?? ((cf, b) => provisionStatus(cf, b))
  const site = deps.site ?? siteStatus
  // Emergency switch (SEDRA_DISABLE_ERP_AUTO_PROVISION): no ledger of a real merchant is STARTED at ERP (a queued request
  // waits as it is, the merchant sees "paused"). It never touches a ledger already running: polling a start in progress,
  // delivery of the outbox, reports and reconciliation all go on. Test businesses that opted in are not affected.
  const startsPaused = (!erpAutoProvisionEnabled(env) || (await getPolicy(c)).accounting_provisioning_paused) && !isErpTestBusiness(gate.tenant)

  const input = await profileInputOf(c, biz.tenant_id, gate.tenant)
  const built = buildProfile(input, 1)
  if (!built.ok && biz.state === "requested") {
    await svc(c).updateErpBusinesses({ id: biz.id, last_error_reason: safeReason(`profile_incomplete:${built.missing.join(".").replace(/[^A-Za-z0-9_.]/g, "_")}`), provision_next_at: new Date(now.getTime() + PROFILE_WAIT_MS) })
    return "waiting_profile"
  }

  // Lazy provisioning (shared-database ERP): a start names why the ledger exists. Without a paid plan, an opt-in or a first
  // financial fact nothing is sent; the request waits and says why.
  const entitlementOrWait = async (): Promise<ErpEntitlement | null> => {
    const e = await (deps.entitlement ?? ledgerEntitlement)(c, gate.tenant)
    if (!e) await svc(c).updateErpBusinesses({ id: biz.id, last_error_reason: "entitlement_missing", provision_next_at: new Date(now.getTime() + PROFILE_WAIT_MS) })
    return e
  }

  let outcome: ProvisionOutcome
  let started = false
  if (biz.state === "provisioning" && biz.erp_step) {
    outcome = await status(cfg, biz.erp_business_id)
    // ERP forgot it (status 404): start again.
    if (outcome.kind === "not_started") {
      if (!built.ok) return failure(c, biz, now, "profile_incomplete", null)
      if (startsPaused) return "paused"
      const entitlement = await entitlementOrWait()
      if (!entitlement) return "waiting_profile"
      if (!hooks.canStart()) return "deferred"
      hooks.spendStart()
      outcome = await start(cfg, biz.erp_business_id, built.profile, entitlement)
      started = true
    }
  } else {
    if (!built.ok) return "waiting_profile"
    if (startsPaused) return "paused"
    const entitlement = await entitlementOrWait()
    if (!entitlement) return "waiting_profile"
    if (!hooks.canStart()) return "deferred"
    hooks.spendStart()
    outcome = await start(cfg, biz.erp_business_id, built.profile, entitlement)
    started = true
  }
  if (outcome.kind === "capacity") return capacityHit(c, biz, now, outcome.reason, c.resolve?.("logger"), elapsedAdjustedRetryAfter(outcome.retry_after_ms, hooks.elapsedMs?.() ?? 0))

  if (outcome.kind === "state" && !outcome.error) {
    if (outcome.state !== "active") {
      await svc(c).updateErpBusinesses({
        id: biz.id, state: "provisioning", erp_step: outcome.state, state_changed_at: biz.state === "provisioning" ? biz.state_changed_at : now,
        last_error_reason: null, provision_next_at: new Date(now.getTime() + POLL_MS), ...(biz.provision_started_at ? {} : { provision_started_at: now }),
      })
      return started ? "started" : "polled"
    }
    const s = await site(cfg, biz.erp_business_id)
    if (s.kind === "ok") {
      await svc(c).updateErpBusinesses({
        id: biz.id, state: "ready", erp_step: "active", erp_company: s.status.company, state_changed_at: now, last_error_reason: null, provision_attempts: 0, provision_next_at: null,
        ...(biz.provision_started_at ? {} : { provision_started_at: now }),
      })
      // From here on events flow. Seed the current master data (profile first: ERP applied version 1 while provisioning).
      try {
        await (deps.seed ?? seedMasterData)(c, biz.tenant_id, env)
      } catch {
        c.resolve?.("logger")?.warn?.(`[erp] initial master data sync failed for ${biz.erp_business_id}; the sweep repeats it`)
      }
      return "ready"
    }
    return failure(c, biz, now, `site_${s.reason}`, "active")
  }
  if (outcome.kind === "state") return failure(c, biz, now, `step_failed_${outcome.state}`, outcome.state)
  if (outcome.kind === "permanent") return failure(c, biz, now, outcome.reason, biz.erp_step ?? null, true)
  if (outcome.kind === "not_started") return failure(c, biz, now, "not_started", null)
  return failure(c, biz, now, outcome.reason, biz.erp_step ?? null)
}

/**
 * The provisioner is full or rate limiting. The business is not failed and its attempts are not counted: it keeps its place
 * in the queue and is tried again after the pause. No further start happens meanwhile (in-process pause), and the platform sees
 * the reason in the job heartbeat (`capacity_blocked`) and on the row (`provision:business_limit_reached`).
 */
async function capacityHit(c: any, biz: any, now: Date, reason: "business_limit_reached" | "rate_limited", log: any, retryAfterMs?: number | null): Promise<Step> {
  // The provisioner's Retry-After raises the pause, never lowers it and never beyond ERP_RETRY_AFTER_PROVISION_CAP_MS (3 hours). Nothing else changes.
  const pause = applyRetryAfter(reason === "business_limit_reached" ? CAPACITY_PAUSE_MS : RATE_LIMIT_PAUSE_MS, retryAfterMs, ERP_RETRY_AFTER_PROVISION_CAP_MS)
  capacityBlock = { until: now.getTime() + pause, reason }
  await svc(c).updateErpBusinesses({ id: biz.id, last_error_reason: safeReason(`provision:${reason}`), provision_next_at: new Date(now.getTime() + pause) })
  log?.warn?.(`[erp] provisioner ${reason}; no more ledgers are started until ${new Date(now.getTime() + pause).toISOString()}`)
  return "capacity"
}

async function failure(c: any, biz: any, now: Date, reason: string, step: string | null, permanent = false): Promise<Step> {
  const attempts = (biz.provision_attempts ?? 0) + 1
  const dead = permanent || attempts >= PROVISION_MAX_FAILURES
  await svc(c).updateErpBusinesses({
    id: biz.id, provision_attempts: attempts, last_error_reason: safeReason(`provision:${reason}`), ...(step ? { erp_step: step } : {}),
    ...(dead ? { state: "failed", state_changed_at: now, provision_next_at: null } : { provision_next_at: new Date(now.getTime() + provisionBackoffMs(attempts)) }),
  })
  return dead ? "failed" : "polled"
}

/**
 * Asks for a ledger (idempotent: one ERP row per tenant, ensureErpBusiness). The business must be eligible (erpEligible: erp_sync
 * on, plan feature, Bahrain/BHD, live merchant, auto-provisioning switch). A test business asks only when it opted in
 * (`settings.erp_profile.auto_provision`), exactly as before, so QA businesses never use the provisioner's limited capacity.
 * Never throws: the callers are hooks of unrelated flows (business creation, plan change).
 */
export type LedgerRequestResult = { status: "requested" | "exists" | "skipped"; reason?: string }
export async function requestLedger(c: any, tenantId: string, trigger: "business_created" | "plan_changed" | "backfill" | "profile_updated" | "validation", env: NodeJS.ProcessEnv = process.env): Promise<LedgerRequestResult> {
  try {
    if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
    if (await erpBusinessOf(c, tenantId)) return { status: "exists" }
    const gate = await erpEligible(c, tenantId, env)
    if (!gate.ok) return { status: "skipped", reason: gate.reason }
    if (isErpTestBusiness(gate.tenant)) {
      const s = typeof gate.tenant.settings === "string" ? safeParse(gate.tenant.settings) : gate.tenant.settings
      if (s?.erp_profile?.auto_provision !== true) return { status: "skipped", reason: "test_business_not_opted_in" }
    }
    await ensureErpBusiness(c, tenantId)
    await auditRequested(c, tenantId, trigger)
    return { status: "requested" }
  } catch {
    try { c.resolve?.("logger")?.warn?.(`[erp] ledger request failed (${trigger})`) } catch { /* logging never fails */ }
    return { status: "skipped", reason: "error" }
  }
}

/** The request in the audit log (system actor, ids only): the merchant's setup is transparent and traceable. */
async function auditRequested(c: any, tenantId: string, trigger: string) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: "system", actor_id: "system", tenant_id: tenantId, capability: "accounting.setup", action_class: "write", status: "success", channel: "system",
      input_redacted: { trigger }, result_summary: { requested: true }, idempotency_key: `erp-ledger-requested:${tenantId}`, duration_ms: 0,
    })
  } catch {
    c.resolve?.("logger")?.warn?.("[erp] could not audit the ledger request")
  }
}

/**
 * NOT SCHEDULED (lazy provisioning, owner decision 2026-12-06): no job or hook calls this. Kept as the explicit operation for
 * when activation is approved, and for tests. It requests a ledger for every eligible business that
 * has none. Real merchants are throttled (BACKFILL_PER_PASS rows per pass; the provisioner's own limits are applied again at
 * start time in provisionPass). Only eligible businesses are touched; an existing row is never changed or deleted.
 */
export async function requestAutoProvisioning(c: any, env: NodeJS.ProcessEnv = process.env, opts: { limit?: number } = {}) {
  if (!erpSyncEnabled(env)) return { requested: 0, waiting: 0 }
  const have = new Set<string>((await require("./business").allErpBusinesses(c, {})).map((b: any) => b.tenant_id))
  const cap = opts.limit ?? provisionLimits(env).backfillPerPass
  let requested = 0
  let live = 0
  let waiting = 0
  for (let skip = 0; ; skip += 200) {
    const tenants: any[] = await c.resolve(TENANT_MODULE).listTenants({}, { take: 200, skip, order: { created_at: "ASC" } })
    for (const t of tenants) {
      if (have.has(t.id)) continue
      const test = isErpTestBusiness(t)
      // Cheap pre-filters: the full gate (plan, switch) runs in requestLedger.
      if (!test && (!isLiveMerchant(t) || !isBahrainBhdBusiness(t) || !erpAutoProvisionEnabled(env))) continue
      if (!test && live >= cap) { waiting += 1; continue }
      const r = await requestLedger(c, t.id, "backfill", env)
      if (r.status === "requested") {
        requested += 1
        if (!test) live += 1
      }
    }
    if (tenants.length < 200) break
  }
  return { requested, waiting }
}

const safeParse = (s: string) => {
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

/** Resets a failed business to `requested` so the next pass provisions it again (used by accounting.retry_failed). */
export async function requestProvisioningAgain(c: any, tenantId: string) {
  const biz = await erpBusinessOf(c, tenantId)
  if (!biz || biz.state !== "failed") return false
  await svc(c).updateErpBusinesses({ id: biz.id, state: "requested", state_changed_at: new Date(), provision_attempts: 0, provision_next_at: null, last_error_reason: null })
  return true
}

export { emitProfileMaster }
