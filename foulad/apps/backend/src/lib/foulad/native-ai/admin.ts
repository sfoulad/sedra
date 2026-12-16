import { z } from "zod"
import { FouladError } from "../errors"
import { AI_EXECUTION_MODULE } from "../../../modules/ai-execution"
import { TENANT_MODULE } from "../../../modules/tenant"
import { isTestBusiness } from "../test-business"
import { isFlaggedTestBusiness } from "../production-metrics"
import { PRICES } from "./pricing"
import { GATE_KEEP, GATE_TRANSIENT_FAILURES, appleConfirmed, appleMinBuild, gateFromJson, withDefaults, DEFAULT_PLATFORM_CEILING_USD_E4, DEFAULT_TENANT_CEILING_USD_E4, DEFAULT_RUN_CEILING_USD_E4, DEFAULT_APPROVAL_THRESHOLD_USD_E4, MAX_ALLOWED_TENANTS, buildGateOpen, type BuildGate, MAX_SHARE_OF_CREDITS, approvalThreshold, tenantCeiling, WARNING_LEVELS, effectiveCap, envEnabled, isOwnerActor, officeActivated, periodOf, runningBuildSha, sameSha, warningLevel, type OfficeActivation, type Control } from "./control"

/**
 * Platform control of native AI execution (docs/native-ai-execution.md §5): the Sedra owner's kill switch,
 * allow-list of businesses (handles validated here), verified monthly credits, reserve, ceilings, model prices and resuming
 * after a suspension. Served by platform-admin routes (/sedra/app/admin/native-ai/*), never by merchant or AI
 * credentials, and audited.
 */
const E4 = z.number().int().min(0).max(2_000_000_000)
const Price = z.object({ input: z.number().min(0).max(1000), output: z.number().min(0).max(1000), cache_read: z.number().min(0).max(1000), cache_write: z.number().min(0).max(1000) }).strict()

export async function currentControl(c: any) {
  const s = c.resolve(AI_EXECUTION_MODULE)
  const [row] = await s.listAiExecutionControls({ key: "global" }, { take: 1 })
  if (!row) return null
  // The platform build gate and Apple's confirmation live in their own rows; the view needs them to say whether a business is active now.
  const [g] = await s.listAiExecutionControls({ key: GATE_KEY }, { take: 1 })
  const [a] = await s.listAiExecutionControls({ key: APPLE_KEY }, { take: 1 })
  return { ...row, office_build_gate: g?.key === GATE_KEY ? gateFromJson(g.office_activations) : null, apple_confirmation: a?.key === APPLE_KEY ? a.office_activations?.apple ?? null : null }
}

export function controlView(row: any) {
  const ctl = withDefaults(row)
  return {
    environment_enabled: envEnabled(), enabled: ctl.enabled, allowed_tenants: ctl.allowed_tenants ?? [], max_allowed_tenants: MAX_ALLOWED_TENANTS,
    /** Ceilings shipped in code, used until an admin sets others (POST admin/native-ai/control). Credits stay unverified until the owner sets them. */
    defaults: { platform_ceiling_usd_e4: DEFAULT_PLATFORM_CEILING_USD_E4, tenant_ceiling_usd_e4: DEFAULT_TENANT_CEILING_USD_E4, run_ceiling_usd_e4: DEFAULT_RUN_CEILING_USD_E4, approval_threshold_usd_e4: DEFAULT_APPROVAL_THRESHOLD_USD_E4, period_credit_usd_e4: null },
    /** What each allowed business may spend in a period: its explicit ceiling, else the default. */
    allowed_tenant_ceilings: Object.fromEntries((ctl.allowed_tenants ?? []).map((t: string) => [t, tenantCeiling(ctl, t)])), period_credit_usd_e4: ctl.period_credit_usd_e4,
    safety_margin_usd_e4: ctl.safety_margin_usd_e4, platform_ceiling_usd_e4: ctl.platform_ceiling_usd_e4, effective_cap_usd_e4: effectiveCap(ctl),
    tenant_ceiling_usd_e4: ctl.tenant_ceiling_usd_e4, tenant_ceilings: ctl.tenant_ceilings ?? {}, run_ceiling_usd_e4: ctl.run_ceiling_usd_e4, approval_threshold_usd_e4: approvalThreshold(ctl),
    model_prices: ctl.model_prices ?? {}, warning_levels: WARNING_LEVELS,
    office_activations: Object.fromEntries(Object.entries(ctl.office_activations ?? {}).map(([t, a]) => [t, { ...(a as any), active: officeActivated(ctl, t) }])), office_build_gate: ctl.office_build_gate ?? null, office_gate_open: buildGateOpen(ctl),
    apple_confirmation: ctl.apple_confirmation ?? null, apple_min_build: appleMinBuild(), apple_confirmed: appleConfirmed(ctl), warned_level: ctl.warned_level ?? null, warned_period: ctl.warned_period ?? null,
    suspended_at: ctl.suspended_at ?? null, suspended_reason: ctl.suspended_reason ?? null, version: row?.version ?? 0, updated_by: row?.updated_by ?? null,
  }
}

export const ControlChange = z.object({
  if_version: z.number().int().min(0), enabled: z.boolean().optional(),
  /** One allowed business by handle (replaces the list); null clears the allow-list. Kept for older callers. */
  allowed_tenant_handle: z.string().trim().min(3).max(64).nullable().optional(),
  /** Owner decision 2026-12-03: the explicit allow-list of businesses, by handle (replaces the list; [] clears it). */
  allowed_tenant_handles: z.array(z.string().trim().min(3).max(64)).max(MAX_ALLOWED_TENANTS).optional(),
  approval_threshold_usd_e4: E4.optional(),
  /** Sedra-Apple's one-time confirmation for all businesses: its build number, at least SEDRA_APPLE_MIN_BUILD (default 11). */
  apple_confirmed_build: z.string().trim().regex(/^\d{1,6}$/).optional(),
  /** Explicit admin re-check of the platform build gate (the job never forces one once a passing record exists). */
  recheck_build_gate: z.literal(true).optional(),
  period_credit_usd_e4: E4.nullable().optional(), safety_margin_usd_e4: E4.nullable().optional(), platform_ceiling_usd_e4: E4.nullable().optional(),
  tenant_ceiling_usd_e4: E4.optional(), tenant_ceilings: z.record(z.string().min(3).max(64), E4).optional(), run_ceiling_usd_e4: E4.optional(),
  model_prices: z.record(z.string().min(3).max(64), Price).optional(), resume: z.literal(true).optional(), reason: z.string().trim().max(300).optional(),
  /**
   * Living Office activation steps for one business (the Core checks are recorded by runOfficeIntegrationChecks):
   * record Sedra-Apple's Build 11 confirmation, then the owner's approval (the calling platform admin), or deactivate.
   */
  activation: z.object({ tenant_id: z.string().min(3).max(64), apple_confirmed_build: z.string().trim().min(1).max(40).optional(), owner_approve: z.literal(true).optional(), deactivate: z.literal(true).optional() }).strict().optional(),
}).strict()

/**
 * Changes that widen what AI may spend are owner-only (SEDRA_OWNER_ACTOR_IDS; follow-up N4): enabling, adding businesses
 * to the allow-list, setting or raising the credits, raising any ceiling. Any platform admin may still disable, remove
 * businesses, raise prices or lower ceilings, so an emergency stop stays easy. Lowering a model price and `resume`
 * (lifting a platform suspension) are owner-only as well.
 */
function widened(cur: Control, i: z.infer<typeof ControlChange>, allowed: string[] | undefined): string[] {
  const out: string[] = []
  if (i.enabled === true && !cur.enabled) out.push("enabled")
  if (allowed?.some((id) => !(cur.allowed_tenants ?? []).includes(id))) out.push("allowed_tenants")
  if (i.period_credit_usd_e4 != null && i.period_credit_usd_e4 > (cur.period_credit_usd_e4 ?? 0)) out.push("period_credit_usd_e4")
  // A null platform ceiling means "the default" (withDefaults), so compare the effective value.
  if (i.platform_ceiling_usd_e4 !== undefined && (i.platform_ceiling_usd_e4 ?? DEFAULT_PLATFORM_CEILING_USD_E4) > (cur.platform_ceiling_usd_e4 ?? DEFAULT_PLATFORM_CEILING_USD_E4)) out.push("platform_ceiling_usd_e4")
  if (i.tenant_ceiling_usd_e4 !== undefined && i.tenant_ceiling_usd_e4 > cur.tenant_ceiling_usd_e4) out.push("tenant_ceiling_usd_e4")
  if (i.run_ceiling_usd_e4 !== undefined && i.run_ceiling_usd_e4 > cur.run_ceiling_usd_e4) out.push("run_ceiling_usd_e4")
  if (i.approval_threshold_usd_e4 !== undefined && i.approval_threshold_usd_e4 > approvalThreshold(cur)) out.push("approval_threshold_usd_e4")
  if (i.tenant_ceilings !== undefined || i.tenant_ceiling_usd_e4 !== undefined) {
    const next = { ...cur, tenant_ceiling_usd_e4: i.tenant_ceiling_usd_e4 ?? cur.tenant_ceiling_usd_e4, tenant_ceilings: i.tenant_ceilings ?? cur.tenant_ceilings }
    const ids = new Set([...Object.keys(cur.tenant_ceilings ?? {}), ...Object.keys(next.tenant_ceilings ?? {})])
    if ([...ids].some((id) => tenantCeiling(next, id) > tenantCeiling(cur, id))) out.push("tenant_ceilings")
  }
  // Lowering any model price makes a run look cheaper than it is, so it widens what the credits buy: owner-only. A model
  // dropped from the map falls back to its default price, which counts as a change too. Raising a price stays open.
  if (i.model_prices !== undefined) {
    const models = new Set([...Object.keys(cur.model_prices ?? {}), ...Object.keys(i.model_prices)])
    const lowered = [...models].some((m) => {
      const before = cur.model_prices?.[m] ?? PRICES[m], after = i.model_prices![m] ?? PRICES[m]
      // A first price for a model with no default price is owner-only too: it newly makes that model spendable.
      if (!before && after) return true
      return !!before && !!after && (["input", "output", "cache_read", "cache_write"] as const).some((k) => after[k] < before[k])
    })
    if (lowered) out.push("model_prices")
  }
  // Lifting the platform suspension re-opens spending after the safety stop: owner-only. Suspending stays open to any admin.
  if (i.resume) out.push("resume")
  // Lowering the margin raises the effective cap; so does anything above that lifts it.
  const merged = { ...cur, ...Object.fromEntries(Object.entries(i).filter(([k, v]) => v !== undefined && ["period_credit_usd_e4", "safety_margin_usd_e4", "platform_ceiling_usd_e4"].includes(k))) } as Control
  merged.platform_ceiling_usd_e4 = merged.platform_ceiling_usd_e4 ?? DEFAULT_PLATFORM_CEILING_USD_E4
  if ((effectiveCap(merged) ?? 0) > (effectiveCap(cur) ?? 0) && !out.some((f) => ["period_credit_usd_e4", "platform_ceiling_usd_e4"].includes(f))) out.push("safety_margin_usd_e4")
  return out
}

export async function setControl(c: any, actorId: string, i: z.infer<typeof ControlChange>, env: Record<string, string | undefined> = process.env) {
  const s = c.resolve(AI_EXECUTION_MODULE)
  let row = await currentControl(c)
  if ((row?.version ?? 0) !== i.if_version) throw new FouladError("conflict", "The control changed since you read it", { reason: "version_mismatch", current_version: row?.version ?? 0 })
  let allowed: string[] | undefined
  if (i.allowed_tenant_handle !== undefined && i.allowed_tenant_handles !== undefined) throw new FouladError("invalid_input", "Send either allowed_tenant_handle or allowed_tenant_handles", { reason: "ambiguous_allow_list" })
  const handles = i.allowed_tenant_handles ?? (i.allowed_tenant_handle === undefined ? undefined : i.allowed_tenant_handle === null ? [] : [i.allowed_tenant_handle])
  if (handles) {
    allowed = []
    for (const handle of [...new Set(handles)]) {
      const [t] = await c.resolve(TENANT_MODULE).listTenants({ handle }, { take: 1 })
      if (!t) throw new FouladError("not_found", "No business with that handle", { reason: "unknown_handle", handle })
      if (t.status !== "active") throw new FouladError("invalid_input", "Only an active business can be allowed", { reason: "tenant_not_active", handle })
      allowed.push(t.id)
    }
  }
  const wide = widened(withDefaults(row), i, allowed)
  if (wide.length && !isOwnerActor(actorId, env)) throw new FouladError("forbidden", "Only the owner can enable AI, add businesses, set or raise credits, raise ceilings, lower model prices or resume after a suspension", { reason: "owner_only", fields: wide })
  if (i.apple_confirmed_build !== undefined && Number(i.apple_confirmed_build) < appleMinBuild(env)) throw new FouladError("invalid_input", `Sedra-Apple's build must be at least ${appleMinBuild(env)}`, { reason: "apple_build_below_minimum", minimum: appleMinBuild(env) })
  if (i.apple_confirmed_build !== undefined && i.activation?.owner_approve) throw new FouladError("invalid_input", "Record Sedra-Apple's confirmation and the owner's approval in separate calls", { reason: "separate_steps_required" })
  const { if_version: _v, resume, reason: _r, activation, allowed_tenant_handle: _h, allowed_tenant_handles: _hs, apple_confirmed_build: appleBuild, recheck_build_gate: recheck, ...fields } = i
  const data: any = { ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)), ...(allowed ? { allowed_tenants: allowed } : {}), ...(resume ? { suspended_at: null, suspended_reason: null } : {}), updated_by: actorId, version: (row?.version ?? 0) + 1 }
  let apple = row?.apple_confirmation ?? null
  if (appleBuild !== undefined) {
    apple = { build: appleBuild, confirmed_at: new Date().toISOString(), confirmed_by: actorId }
    await upsertAux(s, APPLE_KEY, { apple }, actorId)
  }
  if (activation) {
    let all: Record<string, OfficeActivation> = { ...(row?.office_activations ?? {}) }
    if (activation.deactivate) delete all[activation.tenant_id]
    else {
      // One owner approval per business: the Core checks run for it on the spot when no automatic run has passed yet,
      // and Sedra-Apple's confirmation is the single control-level one (or, for older records, the business's own).
      if (activation.apple_confirmed_build && activation.owner_approve) throw new FouladError("invalid_input", "Record Sedra-Apple's confirmation and the owner's approval in separate calls", { reason: "separate_steps_required" })
      if (activation.owner_approve && !isOwnerActor(actorId, env)) throw new FouladError("forbidden", "Only the owner can give the owner approval", { reason: "owner_only" })
      // An older-style Apple step needs the Core checks on record already (it is not the owner's one-call path).
      if (activation.apple_confirmed_build && !all[activation.tenant_id]?.core_checks?.passed_at) throw new FouladError("conflict", "Run the Core integration checks on this business first", { reason: "core_checks_missing" })
      // Re-run when no check ever passed, or when the latest automatic re-check failed (an old passed_at is not enough).
      if (!all[activation.tenant_id]?.core_checks?.passed_at || all[activation.tenant_id]?.core_checks?.passed === false) {
        const ran = await runOfficeIntegrationChecks(c, actorId, activation.tenant_id, runningBuildSha(env) ?? "", { inline: true, env })
        if (!ran.passed) throw new FouladError("conflict", "The Core integration checks did not pass for this business", { reason: "core_checks_failed", results: ran.results })
        row = await currentControl(c)
        all = { ...(row?.office_activations ?? {}) }
        data.version = (row?.version ?? 0) + 1
      }
      const cur: OfficeActivation = { ...(all[activation.tenant_id] ?? {}) }
      if (activation.apple_confirmed_build) Object.assign(cur, { apple_build: activation.apple_confirmed_build, apple_confirmed_at: new Date().toISOString(), apple_confirmed_by: actorId, owner_approved_by: null, owner_approved_at: null })
      if (activation.owner_approve) {
        if (!cur.apple_confirmed_at && !appleConfirmed({ apple_confirmation: apple }, env)) throw new FouladError("conflict", "Sedra-Apple has not confirmed its minimum build", { reason: "apple_confirmation_missing", minimum_build: appleMinBuild(env) })
        Object.assign(cur, { owner_approved_by: actorId, owner_approved_at: new Date().toISOString() })
      }
      all[activation.tenant_id] = cur
    }
    data.office_activations = all
  }
  if (recheck) await runBuildGate(c, { env, now: new Date() })
  const saved = row ? await s.updateAiExecutionControls({ id: row.id, ...data }) : await s.createAiExecutionControls({ key: "global", ...data })
  return controlView({ ...saved, office_build_gate: (recheck ? (await currentControl(c))?.office_build_gate : row?.office_build_gate) ?? null, apple_confirmation: apple })
}

/** Ledger totals for a period: overall, and by business, specialist, assignment and model (actual cost). */
/**
 * Platform AI usage for a period. The budget fields (committed_usd_e4, warning_level, cap) always count every
 * non-simulated run, because QA runs spend real credits. The breakdowns (`by`) are production only by default: runs on
 * test businesses (authoritative flag settings.test_business) are summed under `qa` and listed in `by` only with
 * includeTest.
 */
export async function platformUsage(c: any, period = periodOf(new Date()), o: { includeTest?: boolean } = {}) {
  const runs = await c.resolve(AI_EXECUTION_MODULE).listAiRuns({ period }, { take: 100000 })
  const tenantIds = [...new Set(runs.map((r: any) => r.tenant_id).filter(Boolean))] as string[]
  const tenants = tenantIds.length ? await c.resolve(TENANT_MODULE).listTenants({ id: tenantIds }, { take: tenantIds.length, select: ["id", "settings"] }) : []
  const testTenant = new Set(tenants.filter((t: any) => isFlaggedTestBusiness(t)).map((t: any) => t.id))
  const qa = { runs: 0, used_usd_e4: 0, reserved_usd_e4: 0, businesses: 0 }
  qa.businesses = testTenant.size
  const add = (m: Record<string, any>, k: string, r: any) => {
    const b = (m[k] ??= { used_usd_e4: 0, reserved_usd_e4: 0, runs: 0, refused: 0, failed: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 })
    b.runs++
    if (["reserved", "running"].includes(r.status)) b.reserved_usd_e4 += r.reserved_usd_e4
    else b.used_usd_e4 += r.actual_usd_e4 ?? r.reserved_usd_e4
    if (r.status === "refused") b.refused++
    if (r.status === "failed" || r.status === "abandoned") b.failed++
    for (const t of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"]) b[t] += r[t] ?? 0
  }
  const by = { business: {} as Record<string, any>, specialist: {} as Record<string, any>, assignment: {} as Record<string, any>, model: {} as Record<string, any> }
  const simulated = { runs: 0, usd_e4: 0 }
  let committedAll = 0 // QA runs not listed in `by` (they still spend real credits)
  for (const r of runs) {
    // Fake-provider activity is never real spend: counted apart, never in the totals below.
    if (r.simulated) { simulated.runs++; simulated.usd_e4 += r.actual_usd_e4 ?? r.reserved_usd_e4; continue }
    const isQa = testTenant.has(r.tenant_id)
    if (isQa) {
      qa.runs++
      if (["reserved", "running"].includes(r.status)) qa.reserved_usd_e4 += r.reserved_usd_e4
      else qa.used_usd_e4 += r.actual_usd_e4 ?? r.reserved_usd_e4
      committedAll += ["reserved", "running"].includes(r.status) ? r.reserved_usd_e4 : r.actual_usd_e4 ?? r.reserved_usd_e4
      if (!o.includeTest) continue
    }
    add(by.business, r.tenant_id, r)
    add(by.specialist, r.specialist ?? "none", r)
    if (r.assignment_id) add(by.assignment, r.assignment_id, r)
    add(by.model, r.model, r)
  }
  const row = await currentControl(c)
  const ctl = withDefaults(row)
  const listed = Object.values(by.business).reduce((s: number, b: any) => s + b.used_usd_e4 + b.reserved_usd_e4, 0)
  // Budget: every real (non-simulated) run, production and QA. When QA runs are listed in `by` they are already in it.
  const committed = listed + (o.includeTest ? 0 : committedAll)
  const productionCommitted = listed - (o.includeTest ? qa.used_usd_e4 + qa.reserved_usd_e4 : 0)
  return {
    period, committed_usd_e4: committed, credits_usd_e4: ctl.period_credit_usd_e4, ceiling_share: MAX_SHARE_OF_CREDITS, effective_cap_usd_e4: effectiveCap(ctl),
    reserve_usd_e4: ctl.period_credit_usd_e4 != null ? ctl.period_credit_usd_e4 - (effectiveCap(ctl) ?? 0) : null,
    warning_level: warningLevel(ctl, committed), suspended_at: ctl.suspended_at ?? null, by, simulated,
    test_data_included: o.includeTest === true, production_committed_usd_e4: productionCommitted,
    qa: { ...qa, description: "Runs on test businesses (QA). Real spend: included in committed_usd_e4; listed in `by` only with include_test=1." },
  }
}

type CheckResult = { name: string; ok: boolean; detail?: unknown; transient?: boolean }
const checker = (results: CheckResult[]) => async (name: string, fn: () => Promise<unknown>) => {
  try { const detail = await fn(); results.push({ name, ok: true, ...(detail !== undefined ? { detail } : {}) }) } catch (e: any) { results.push({ name, ok: false, detail: String(e?.message ?? e).slice(0, 200), ...(e?.transient ? { transient: true } : {}) }) }
}
/** A database query that itself fails (connection, timeout) is transient; a query that answers "no" is a definite failure. */
const transientQuery = async (fn: () => Promise<any>): Promise<any> => {
  try { return await fn() } catch (e: any) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { transient: true }) }
}

/** The Core checks that need no business: schema, database-time triggers, capabilities registered. */
async function platformChecks(c: any, check: ReturnType<typeof checker>) {
  const pg = c.resolve("__pg_connection__")
  await check("schema", async () => {
    const { rows } = await transientQuery(() => pg.raw(`select table_name, column_name from information_schema.columns where (table_name = 'foulad_business_assignment' and column_name in ('lifecycle','execution_mode','specialist','last_report_at','expected_duration_s','lease_expires_at','condition','retry_count')) or (table_name = 'foulad_ai_run' and column_name = 'simulated') or (table_name = 'foulad_ai_execution_control' and column_name = 'office_activations')`))
    if (rows.length < 10) throw new Error(`missing columns (${rows.length}/10)`)
  })
  await check("db_time_trigger", async () => {
    const { rows } = await transientQuery(() => pg.raw(`select count(*)::int as n from pg_trigger where tgname like '%_stamp_db_time'`))
    if (Number(rows[0]?.n) < 10) throw new Error(`triggers: ${rows[0]?.n}`)
  })
  await check("capabilities", async () => {
    const { getCapability } = require("../capabilities")
    const missing = ["office.feed", "office.assignment.report", "office.assignments.create", "office.assignments.cancel", "office.assignments.retry", "office.ai_usage", "office.personalisation.get", "office.personalisation.set"].filter((n) => !getCapability(n))
    if (missing.length) throw new Error(`missing ${missing.join(", ")}`)
  })
}

const GATE_KEY = "office_build_gate"
const APPLE_KEY = "office_apple_confirmation"
const gateAttempts = new Map<string, number>()
/** A failed or missing gate is re-checked lazily at most this often per build (the job re-checks a missing or failed gate each tick). */
export const GATE_RETRY_MS = 60_000

/** Own-row upsert (no global version bump) for the gate and Apple's confirmation. */
async function upsertAux(s: any, key: string, json: Record<string, unknown>, by: string) {
  const [row] = await s.listAiExecutionControls({ key }, { take: 1 })
  if (row) await s.updateAiExecutionControls({ id: row.id, office_activations: json, updated_by: by, version: (row.version ?? 0) + 1 })
  else await s.createAiExecutionControls({ key, office_activations: json, updated_by: by, version: 1 })
}

/**
 * Platform release gate (owner decision 2026-12-03): runs the business-independent Core integration checks for the
 * running build and records the result per SHA (the newest few kept), in its own control row, so instances on different
 * builds never overwrite each other. Automatic and lazy: the Living Office job and the first request after a deploy
 * evaluate a build that has no passing record; a passing record is never re-run except by an explicit admin re-check.
 * It fails closed: a definite check failure, or a build whose SHA is unknown, serves nobody. A transient failure (the
 * database unreachable) does not close an open gate until GATE_TRANSIENT_FAILURES in a row.
 */
export async function runBuildGate(c: any, o: { env?: Record<string, string | undefined>; now?: Date } = {}): Promise<BuildGate | null> {
  const running = runningBuildSha(o.env ?? process.env)
  if (!running) return null
  const results: CheckResult[] = []
  const check = checker(results)
  try { await platformChecks(c, check) } catch (e: any) { results.push({ name: "gate_error", ok: false, detail: String(e?.message ?? e).slice(0, 200), ...(e?.transient ? { transient: true } : {}) }) }
  const at = (o.now ?? new Date()).toISOString()
  const s = c.resolve(AI_EXECUTION_MODULE)
  const [row] = await s.listAiExecutionControls({ key: GATE_KEY }, { take: 1 })
  const stored = row?.office_activations ?? {}
  const gates: Record<string, BuildGate> = { ...(stored.gates ?? {}) }
  const prev: BuildGate | undefined = gates[running] ?? (stored.gate && sameSha(stored.gate.sha, running) ? stored.gate : undefined)
  const ok = results.length > 0 && results.every((r) => r.ok)
  const definite = results.length === 0 || results.some((r) => !r.ok && !r.transient)
  let gate: BuildGate
  if (ok) gate = { sha: running, passed: true, checked_at: at, results, transient_failures: 0 }
  else if (!definite && prev?.passed) {
    const n = (prev.transient_failures ?? 0) + 1
    // Re-checked, not flipped: the open gate stays open until the failures are consecutive enough.
    gate = n >= GATE_TRANSIENT_FAILURES ? { sha: running, passed: false, checked_at: at, results, transient_failures: n } : { ...prev, transient_failures: n, last_failure_at: at }
  } else gate = { sha: running, passed: false, checked_at: at, results, transient_failures: definite ? 0 : (prev?.transient_failures ?? 0) + 1 }
  gates[running] = gate
  const keep = Object.entries(gates).sort((x, y) => String(y[1].checked_at).localeCompare(String(x[1].checked_at))).slice(0, GATE_KEEP)
  await upsertAux(s, GATE_KEY, { gate, gates: Object.fromEntries(keep) }, "system")
  return gate
}

/**
 * Makes sure the gate for the running build has been evaluated: a no-op when it already passes (never forced, even by the
 * job); otherwise (no record for this build, or a failed one) runs it, throttled per build. `force` is for an explicit
 * admin re-check only. Returns the current gate; never throws.
 */
export async function ensureBuildGate(c: any, current: BuildGate | null | undefined, o: { env?: Record<string, string | undefined>; force?: boolean } = {}): Promise<BuildGate | null | undefined> {
  const env = o.env ?? process.env
  const running = runningBuildSha(env)
  if (!running) return current
  if (!o.force && current?.passed && sameSha(current.sha, running)) return current
  const last = gateAttempts.get(running) ?? 0
  if (!o.force && Date.now() - last < GATE_RETRY_MS) return current
  gateAttempts.set(running, Date.now())
  try { return (await runBuildGate(c, { env })) ?? current } catch { return current }
}

/**
 * Core-side integration checks for activating the Living Office on one business (any active business; deterministic;
 * no AI, no credits, no writes to the business's data): the business-independent checks plus the business's own.
 * The latest result is stored on the business's persistent activation record (`system`: the automatic re-run, which
 * never bumps the control version an admin is editing). A pass records `passed_at`; a failure on an existing record is
 * stored as informational (the platform gate, not this check, decides whether the office is served).
 */
export async function runOfficeIntegrationChecks(c: any, actorId: string, tenantId: string, deployedSha: string, o: { system?: boolean; inline?: boolean; env?: Record<string, string | undefined> } = {}) {
  const results: CheckResult[] = []
  // The SHA must be the running build's: the checks prove THIS deployment, never a caller-supplied claim.
  const running = runningBuildSha(o.env ?? process.env)
  results.push(sameSha(deployedSha, running) ? { name: "deployed_sha", ok: true, detail: running } : { name: "deployed_sha", ok: false, detail: running ? "does not match the running build" : "running build SHA unknown" })
  const check = checker(results)
  const pg = c.resolve("__pg_connection__")
  await check("business_active", async () => {
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
    if (t?.status !== "active") throw new Error("the business is not active")
    return { test_business: isTestBusiness(t) }
  })
  await platformChecks(c, check)
  await check("feed_reads", async () => {
    const s = c.resolve("foulad_business_memory")
    const [a, e] = await Promise.all([s.listBusinessAssignments({ tenant_id: tenantId }, { take: 1 }), s.listBusinessActivities({ tenant_id: tenantId }, { take: 1 })])
    return { assignments: a.length, events: e.length }
  })
  await check("ledger", async () => { await pg.raw(`select count(*) from "foulad_ai_run" where tenant_id = ?`, [tenantId]) })
  const passed = results.every((r) => r.ok)
  const row = await currentControl(c)
  const all: Record<string, OfficeActivation> = { ...(row?.office_activations ?? {}) }
  const now = new Date().toISOString()
  if (o.system) {
    // The automatic re-check writes only this business's `core_checks` (and the informational deployed_sha), in one
    // statement, and only while its record still exists. It never writes back the whole object, so it cannot overwrite
    // an approval, a deactivation or another business saved between this read and this write.
    const rec = all[tenantId]
    if (rec) {
      const core = passed ? { ...(rec.core_checks ?? {}), passed_at: now, last_checked_at: now, passed: true, results } : { ...(rec.core_checks ?? {}), last_checked_at: now, passed: false, results }
      const pg = c.resolve("__pg_connection__")
      const set = `jsonb_set(office_activations, array[?::text, 'core_checks'], ?::jsonb, true)`
      const sql = passed ? `jsonb_set(${set}, array[?::text, 'deployed_sha'], to_jsonb(?::text), true)` : set
      await pg.raw(`update "foulad_ai_execution_control" set office_activations = ${sql}, updated_at = now() where key = 'global' and deleted_at is null and jsonb_exists(office_activations, ?::text)`, passed ? [tenantId, JSON.stringify(core), tenantId, running!, tenantId] : [tenantId, JSON.stringify(core), tenantId])
    }
    return { tenant_id: tenantId, deployed_sha: deployedSha, passed, results }
  }
  if (passed) {
    all[tenantId] = { ...(all[tenantId] ?? {}), deployed_sha: running!, core_checks: { ...(all[tenantId]?.core_checks ?? {}), passed_at: now, last_checked_at: now, passed: true, results } }
    const s = c.resolve(AI_EXECUTION_MODULE)
    // `inline` (inside setControl's own versioned write): no version bump here; setControl bumps it once.
    const bump = o.inline ? {} : { updated_by: actorId, version: (row?.version ?? 0) + 1 }
    if (row) await s.updateAiExecutionControls({ id: row.id, office_activations: all, ...bump })
    else await s.createAiExecutionControls({ key: "global", office_activations: all, updated_by: actorId, version: 1 })
  }
  return { tenant_id: tenantId, deployed_sha: deployedSha, passed, results }
}

/** How often the automatic re-run refreshes one business's stored Core-check result. */
export const CORE_CHECK_REFRESH_MS = 60 * 60_000

/**
 * Automatic per-business Core checks (follow-up N1): for each business with a pending or active activation record, run
 * the checks for the running build and store the result on its record. Called by the Living Office job after the gate
 * passes; at most hourly per business; never throws.
 */
export async function refreshCoreChecks(c: any, o: { env?: Record<string, string | undefined>; now?: Date } = {}): Promise<number> {
  const env = o.env ?? process.env
  const running = runningBuildSha(env)
  if (!running) return 0
  let n = 0
  try {
    const row = await currentControl(c)
    for (const [tenantId, rec] of Object.entries((row?.office_activations ?? {}) as Record<string, OfficeActivation>)) {
      const last = rec.core_checks?.last_checked_at ?? rec.core_checks?.passed_at
      if (last && (o.now ?? new Date()).getTime() - new Date(last).getTime() < CORE_CHECK_REFRESH_MS && rec.core_checks?.passed !== false) continue
      try { await runOfficeIntegrationChecks(c, "system", tenantId, running, { system: true, env }); n++ } catch { /* one business never stops the others */ }
    }
  } catch { /* the gate and the job go on */ }
  return n
}
