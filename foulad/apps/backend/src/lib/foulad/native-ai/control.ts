import { featureEnabled } from "../feature-flags"

/**
 * Admission and suspension rules for native AI execution (pure; docs/native-ai-execution.md §4).
 * All amounts are usd_e4 (10000 = $1.00).
 */
export type Control = {
  enabled: boolean
  allowed_tenants: string[] | null
  period_credit_usd_e4: number | null
  safety_margin_usd_e4: number | null
  platform_ceiling_usd_e4: number | null
  tenant_ceiling_usd_e4: number
  tenant_ceilings: Record<string, number> | null
  run_ceiling_usd_e4: number
  approval_threshold_usd_e4?: number | null
  suspended_at: Date | string | null
  suspended_reason: string | null
  model_prices?: Record<string, { input: number; output: number; cache_read: number; cache_write: number }> | null
  warned_level?: number | null
  warned_period?: string | null
  office_activations?: Record<string, OfficeActivation> | null
  /** Platform release gate for the running build (see BuildGate); loaded from its own row by the ledger store. */
  office_build_gate?: BuildGate | null
  /** Sedra-Apple's one-time minimum-build confirmation for all businesses (own row, loaded by the ledger store). */
  apple_confirmation?: AppleConfirmation | null
}

/**
 * Platform release gate of the Living Office: the Core integration checks that need no business, run automatically for
 * each build (a job and, lazily, the first request after a deploy; no human step) and recorded with the build's SHA.
 * Fails closed: no record for the running build, or a failed one, serves nobody.
 */
export type BuildGate = {
  sha: string; passed: boolean; checked_at: string; results?: unknown
  /** Consecutive transient (database unreachable) failures of an open gate; it closes only at GATE_TRANSIENT_FAILURES. */
  transient_failures?: number
  last_failure_at?: string
}
/** A transient failure never closes an open gate by itself: this many consecutive ones do. A definite check failure closes at once. */
export const GATE_TRANSIENT_FAILURES = 3
/** Gate records kept per SHA (the newest few), so instances running different builds never overwrite each other. */
export const GATE_KEEP = 5

/**
 * Sedra-Apple's confirmation, once for all businesses (owner decision, follow-up N1): the minimum Apple build whose
 * checks passed against Core. It is only valid while at least the configured minimum build (SEDRA_APPLE_MIN_BUILD,
 * default 11), so raising the minimum invalidates an older confirmation. It is separate from the owner's approval.
 */
export type AppleConfirmation = { build: string; confirmed_at: string; confirmed_by: string }
export const DEFAULT_APPLE_MIN_BUILD = 11
export function appleMinBuild(env: Record<string, string | undefined> = process.env): number {
  const n = Number(String(env.SEDRA_APPLE_MIN_BUILD ?? "").trim())
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_APPLE_MIN_BUILD
}
export function appleConfirmed(c: Pick<Control, "apple_confirmation">, env: Record<string, string | undefined> = process.env): boolean {
  const a = c.apple_confirmation
  return !!a?.confirmed_at && /^\d+$/.test(String(a.build)) && Number(a.build) >= appleMinBuild(env)
}

/** The gate record for the running build, out of the gate row's JSON ({ gates: { [sha]: gate }, gate: latest written }). */
export function gateFromJson(json: any, env: Record<string, string | undefined> = process.env): BuildGate | null {
  const running = runningBuildSha(env)
  const g = running ? json?.gates?.[running] : null
  return g ?? json?.gate ?? null
}

/**
 * Living Office activation of one business (activation checklist, living-office-contracts.md §10): Core-side
 * integration checks passed on that business, Sedra-Apple's minimum build confirmed, owner approval. It is
 * persistent: a deploy does not clear it; it ends only by explicit deactivation, or while the platform build gate
 * is not passing. `deployed_sha` is informational (the build the checks ran on). Whether a business is activated for
 * the Living Office is separate from whether it may spend AI credits (the AI allow-list, ceilings and credits).
 */
export type OfficeActivation = {
  deployed_sha?: string | null
  /** passed_at: the last pass (needed to be active). last_checked_at / passed / results: the latest automatic re-check, informational. */
  core_checks?: { passed_at?: string | null; results?: unknown; last_checked_at?: string | null; passed?: boolean | null } | null
  apple_confirmed_at?: string | null
  apple_build?: string | null
  apple_confirmed_by?: string | null
  owner_approved_by?: string | null
  owner_approved_at?: string | null
}
/** The commit SHA of the running build (Railway or the deploy pipeline sets it); null when unknown (local runs). */
export function runningBuildSha(env: Record<string, string | undefined> = process.env): string | null {
  const s = String(env.FOULAD_BUILD_SHA ?? env.RAILWAY_GIT_COMMIT_SHA ?? "").trim().toLowerCase()
  return /^[0-9a-f]{7,40}$/.test(s) ? s : null
}
/** Two SHAs name the same commit when the shorter (at least 7 hex characters) is a prefix of the longer. */
export function sameSha(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  const [x, y] = [a.toLowerCase(), b.toLowerCase()].sort((m, n) => m.length - n.length)
  return x.length >= 7 && y.startsWith(x)
}

/** Owner identities allowed to give the owner approval (SEDRA_OWNER_ACTOR_IDS, comma-separated user ids; unset = nobody). */
export function isOwnerActor(actorId: string, env: Record<string, string | undefined> = process.env) {
  return String(env.SEDRA_OWNER_ACTOR_IDS ?? "").split(",").map((x) => x.trim()).filter(Boolean).includes(actorId)
}

/** Whether the platform gate passed for the build that is running now. */
export function buildGateOpen(c: Pick<Control, "office_build_gate">, env: Record<string, string | undefined> = process.env): boolean {
  const g = c.office_build_gate
  return !!g?.passed && sameSha(g.sha, runningBuildSha(env))
}

/**
 * The Living Office serves a business when its release switch is on (default) and the automatic platform build gate
 * passes for the running build. Owner directive 2026-12-05 (enable by default): no per-business owner approval or
 * Sedra-Apple confirmation is needed any more; a business record in `office_activations` only stores its automatic
 * Core checks. AI spend is separate and keeps its own controls (eligibility below: credits, ceilings, approvals).
 */
export function officeActivated(c: Pick<Control, "office_activations" | "office_build_gate" | "apple_confirmation">, _tenantId: string, env: Record<string, string | undefined> = process.env): boolean {
  if (!featureEnabled("living_office", env)) return false
  return buildGateOpen(c, env)
}

/** Owner NA5: runs estimated above this need a person's approval first ($0.25 = 2500 usd_e4). */
export const DEFAULT_APPROVAL_THRESHOLD_USD_E4 = 2500
/**
 * Conservative default ceilings shipped in code (owner decision 2026-12-03, contracts TRACKER decision 4): they exist
 * before any admin sets them and stay configurable through POST admin/native-ai/control without a deploy. Spending
 * stays off regardless (enabled false, env switch unset) and credits stay unverified (period_credit_usd_e4 null).
 */
export const DEFAULT_PLATFORM_CEILING_USD_E4 = 100_000 // $10 per period
export const DEFAULT_TENANT_CEILING_USD_E4 = 30_000
export const DEFAULT_RUN_CEILING_USD_E4 = 5_000
export const CLOSED: Control = {
  enabled: false, allowed_tenants: [], period_credit_usd_e4: null, safety_margin_usd_e4: null, platform_ceiling_usd_e4: DEFAULT_PLATFORM_CEILING_USD_E4,
  tenant_ceiling_usd_e4: DEFAULT_TENANT_CEILING_USD_E4, tenant_ceilings: null, run_ceiling_usd_e4: DEFAULT_RUN_CEILING_USD_E4, approval_threshold_usd_e4: DEFAULT_APPROVAL_THRESHOLD_USD_E4, suspended_at: null, suspended_reason: null,
  model_prices: null, warned_level: null, warned_period: null, office_activations: null, office_build_gate: null, apple_confirmation: null,
}
export const DEFAULT_CONTROL = CLOSED
/** A stored control row over the defaults; a stored null platform ceiling (an older row) falls back to the default one. */
export const withDefaults = (row?: Partial<Control> | null): Control => {
  const c: Control = row ? { ...CLOSED, ...row } : { ...CLOSED }
  if (c.platform_ceiling_usd_e4 == null) c.platform_ceiling_usd_e4 = DEFAULT_PLATFORM_CEILING_USD_E4
  return c
}

/**
 * Owner parameters (2026-11-30): execution may use at most 80% of the verified monthly included credits; the other
 * 20% is a reserve execution never touches. One shared pool for all specialists; per-business ceilings still apply.
 * Warnings are raised at 50%, 75% and 90% of the 80% ceiling (40%, 60% and 72% of the credits).
 */
export const MAX_SHARE_OF_CREDITS = 0.8
export const WARNING_LEVELS = [50, 75, 90] as const

export const approvalThreshold = (c: Pick<Control, "approval_threshold_usd_e4">) => c.approval_threshold_usd_e4 ?? DEFAULT_APPROVAL_THRESHOLD_USD_E4
/** Owner decision 2026-12-03: an explicit allow-list of legitimate businesses (was exactly one internal test business). */
export const MAX_ALLOWED_TENANTS = 10

export type Denial =
  | "disabled_by_environment" | "disabled" | "not_allowed" | "not_test_business" /* retired: kept for old clients */ | "not_activated" | "suspended" | "credits_unverified"
  | "run_ceiling" | "platform_ceiling" | "ai_budget_exhausted"

/** Deploy-level kill switch: nothing runs unless the backend's environment says SEDRA_NATIVE_AI=enabled. */
export const envEnabled = (env: Record<string, string | undefined> = process.env) => env.SEDRA_NATIVE_AI === "enabled"

/** The ceiling execution may never pass: the lower of the owner's ceiling and the credits minus the safety margin. */
export function effectiveCap(c: Control): number | null {
  if (c.period_credit_usd_e4 == null || c.period_credit_usd_e4 <= 0) return null
  // The reserve is never below 20%: a smaller configured margin is ignored, a larger one is honoured.
  const floor = Math.ceil(c.period_credit_usd_e4 * (1 - MAX_SHARE_OF_CREDITS))
  const margin = Math.max(floor, c.safety_margin_usd_e4 ?? floor)
  const cap = c.period_credit_usd_e4 - margin
  return Math.max(0, c.platform_ceiling_usd_e4 == null ? cap : Math.min(cap, c.platform_ceiling_usd_e4))
}

/** Highest warning level (percent of the effective cap) the committed spend has reached, or null. */
export function warningLevel(c: Control, platformCommitted: number): number | null {
  const cap = effectiveCap(c)
  if (!cap) return null
  const pct = (platformCommitted / cap) * 100
  return [...WARNING_LEVELS].reverse().find((l) => pct >= l) ?? null
}

/** Business-level warning for the app: approaching (>= 80% of its cap) or reached. */
export function tenantWarning(used: number, cap: number): "approaching_cap" | "cap_reached" | null {
  if (cap <= 0 || used >= cap) return "cap_reached"
  return used >= cap * 0.8 ? "approaching_cap" : null
}

export const tenantCeiling = (c: Control, tenantId: string) => c.tenant_ceilings?.[tenantId] ?? c.tenant_ceiling_usd_e4

/**
 * The business a run is for. `is_test_business` only labels the ledger breakdowns (test runs stay separate); it is no
 * longer an admission gate. `suspended` is the business's own status (a suspended business is denied).
 */
export type BusinessRef = { id: string; is_test_business?: boolean; suspended?: boolean }

/** Whether a business may use native execution at all (no amounts involved). */
export function eligibility(c: Control, t: BusinessRef, env = process.env): Denial | null {
  if (!envEnabled(env)) return "disabled_by_environment"
  if (!c.enabled) return "disabled"
  const allowed = c.allowed_tenants ?? []
  if (allowed.length > MAX_ALLOWED_TENANTS || !allowed.includes(t.id)) return "not_allowed"
  // A suspended business never spends, even when it is still on the allow-list.
  if (t.suspended) return "not_allowed"
  if (!officeActivated(c, t.id, env)) return "not_activated"
  if (c.suspended_at) return "suspended"
  if (effectiveCap(c) == null) return "credits_unverified"
  return null
}

/** Committed cost in one pool: real spend, or simulated (fake provider) activity, which is never real spend. */
export type Totals = { platform_committed_usd_e4: number; tenant_committed_usd_e4: number }

/**
 * Admission of one run with a worst-case reservation `estimate`. `committed` counts settled actual cost plus open
 * reservations in the period. `suspend` is set when the platform cap itself is the reason, so execution stops for
 * everyone before the credits are exhausted.
 */
export function admit(c: Control, t: BusinessRef, totals: Totals, estimate: number, env = process.env): { ok: true } | { ok: false; reason: Denial; suspend?: string } {
  const e = eligibility(c, t, env)
  if (e) return { ok: false, reason: e }
  if (estimate > c.run_ceiling_usd_e4) return { ok: false, reason: "run_ceiling" }
  const cap = effectiveCap(c)!
  if (totals.platform_committed_usd_e4 + estimate > cap) return { ok: false, reason: "platform_ceiling", suspend: "credit_safety_margin" }
  if (totals.tenant_committed_usd_e4 + estimate > tenantCeiling(c, t.id)) return { ok: false, reason: "ai_budget_exhausted" }
  return { ok: true }
}

/**
 * After every settlement: suspend when the 80% ceiling is reached, and already when the headroom below it can no
 * longer hold one maximum-size run, so no run can ever cross it (the 20% reserve stays untouched).
 */
export function shouldSuspend(c: Control, platformCommitted: number): string | null {
  const cap = effectiveCap(c)
  if (cap == null) return null
  if (platformCommitted >= cap) return "credit_ceiling_reached"
  return cap - platformCommitted < c.run_ceiling_usd_e4 ? "credit_safety_margin" : null
}

export const periodOf = (d: Date) => d.toISOString().slice(0, 7)
