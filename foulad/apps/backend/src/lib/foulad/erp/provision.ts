import { ERP_MODULE } from "../../../modules/erp"
import { TENANT_MODULE } from "../../../modules/tenant"
import { erpBusinessOf, ensureErpBusiness, safeReason } from "./business"
import { erpGatewayConfig, provisionBusiness, provisionStatus, siteStatus, type ErpGatewayConfig, type ProvisionOutcome } from "./client"
import { buildProfile } from "./events"
import { emitProfileMaster, profileInputOf, seedMasterData } from "./master"
import { erpEligible, erpSyncEnabled, planAllowsErp } from "./outbox"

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
 * The merchant profile is the snapshot Core owns (business profile, VAT registration, tenant). Required by ERP and not held
 * by Core for every business: commercial registration number, city. A business without them is not sent anything: it stays
 * `requested` and reports `profile_incomplete:<fields>`; a test business can supply them in `settings.erp_profile`.
 * Only Bahrain and BHD are accepted by ERP (anything else is a 422 there). The logo is not sent.
 */
export const PROVISION_MAX_FAILURES = 8
export const PROVISION_BACKOFF_BASE_MS = 60_000
export const PROVISION_BACKOFF_MAX_MS = 30 * 60_000
const PROFILE_WAIT_MS = 15 * 60_000
const POLL_MS = 20_000

const svc = (c: any) => c.resolve(ERP_MODULE)

export type ProvisionSummary = { skipped?: string; considered: number; started: number; polled: number; ready: number; waiting_profile: number; failed: number }

export const provisionBackoffMs = (failures: number) => Math.min(PROVISION_BACKOFF_MAX_MS, PROVISION_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1))

export type ProvisionDeps = {
  start?: (cfg: ErpGatewayConfig, business: string, profile: Record<string, unknown>) => Promise<ProvisionOutcome>
  status?: (cfg: ErpGatewayConfig, business: string) => Promise<ProvisionOutcome>
  site?: typeof siteStatus
  seed?: typeof seedMasterData
}

/** One pass over the businesses that are requested or provisioning. Never throws for one business's failure. */
export async function provisionPass(c: any, opts: { env?: NodeJS.ProcessEnv; now?: Date; limit?: number; config?: ErpGatewayConfig | null; deps?: ProvisionDeps } = {}): Promise<ProvisionSummary> {
  const env = opts.env ?? process.env
  const out: ProvisionSummary = { considered: 0, started: 0, polled: 0, ready: 0, waiting_profile: 0, failed: 0 }
  if (!erpSyncEnabled(env)) return { ...out, skipped: "disabled" }
  const cfg = opts.config === undefined ? erpGatewayConfig(env) : opts.config
  if (!cfg) return { ...out, skipped: "not_configured" }
  const now = opts.now ?? new Date()
  const rows = await svc(c).listErpBusinesses({ state: ["requested", "provisioning"] }, { take: opts.limit ?? 10, order: { requested_at: "ASC" } })
  for (const biz of rows) {
    if (biz.provision_next_at && new Date(biz.provision_next_at) > now) continue
    out.considered += 1
    try {
      const r = await provisionOne(c, biz, cfg, now, env, opts.deps ?? {})
      out[r] += 1
    } catch {
      c.resolve?.("logger")?.warn?.(`[erp] provisioning pass failed for ${biz.erp_business_id}`)
    }
  }
  return out
}

type Step = "started" | "polled" | "ready" | "waiting_profile" | "failed"

async function provisionOne(c: any, biz: any, cfg: ErpGatewayConfig, now: Date, env: NodeJS.ProcessEnv, deps: ProvisionDeps): Promise<Step> {
  const gate = await erpEligible(c, biz.tenant_id, env)
  // Flag off or no longer a test business: nothing is sent; the row waits as it is (a non-test business never provisions).
  if (!gate.ok) return "waiting_profile"
  const start = deps.start ?? ((cf, b, p) => provisionBusiness(cf, b, p))
  const status = deps.status ?? ((cf, b) => provisionStatus(cf, b))
  const site = deps.site ?? siteStatus

  const input = await profileInputOf(c, biz.tenant_id, gate.tenant)
  const built = buildProfile(input, 1)
  if (!built.ok && biz.state === "requested") {
    await svc(c).updateErpBusinesses({ id: biz.id, last_error_reason: safeReason(`profile_incomplete:${built.missing.join(".").replace(/[^A-Za-z0-9_.]/g, "_")}`), provision_next_at: new Date(now.getTime() + PROFILE_WAIT_MS) })
    return "waiting_profile"
  }

  let outcome: ProvisionOutcome
  let started = false
  if (biz.state === "provisioning" && biz.erp_step) {
    outcome = await status(cfg, biz.erp_business_id)
    // ERP forgot it (status 404): start again.
    if (outcome.kind === "not_started") {
      if (!built.ok) return failure(c, biz, now, "profile_incomplete", null)
      outcome = await start(cfg, biz.erp_business_id, built.profile)
      started = true
    }
  } else {
    if (!built.ok) return "waiting_profile"
    outcome = await start(cfg, biz.erp_business_id, built.profile)
    started = true
  }

  if (outcome.kind === "state" && !outcome.error) {
    if (outcome.state !== "active") {
      await svc(c).updateErpBusinesses({
        id: biz.id, state: "provisioning", erp_step: outcome.state, state_changed_at: biz.state === "provisioning" ? biz.state_changed_at : now,
        last_error_reason: null, provision_next_at: new Date(now.getTime() + POLL_MS),
      })
      return started ? "started" : "polled"
    }
    const s = await site(cfg, biz.erp_business_id)
    if (s.kind === "ok") {
      await svc(c).updateErpBusinesses({
        id: biz.id, state: "ready", erp_step: "active", erp_company: s.status.company, state_changed_at: now, last_error_reason: null, provision_attempts: 0, provision_next_at: null,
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
 * The trigger for test businesses that opt in (`settings.test_business` and `settings.erp_profile.auto_provision === true`)
 * before they have any financial fact: creates the ERP row (state requested). Real merchants are never touched.
 */
export async function requestAutoProvisioning(c: any, env: NodeJS.ProcessEnv = process.env, opts: { limit?: number } = {}) {
  if (!erpSyncEnabled(env)) return { requested: 0 }
  const tenants: any[] = await c.resolve(TENANT_MODULE).listTenants({}, { take: opts.limit ?? 500 })
  let requested = 0
  for (const t of tenants) {
    const s = typeof t.settings === "string" ? safeParse(t.settings) : t.settings
    if (s?.test_business !== true || s?.erp_profile?.auto_provision !== true) continue
    if (await erpBusinessOf(c, t.id)) continue
    if (!(await planAllowsErp(c, t.id))) continue
    await ensureErpBusiness(c, t.id)
    requested += 1
  }
  return { requested }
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
