import { TENANT_MODULE } from "../../../modules/tenant"
import { isTestBusiness } from "../test-business"
import { admit, eligibility, periodOf, shouldSuspend, warningLevel, type BusinessRef, type Denial } from "./control"
import { PgLedgerStore, type LedgerStore, type RunRow } from "./ledger"
import { costOf, estimateTokens, worstCase } from "./pricing"
import { PURPOSES, type AiProvider, type AiResult, type AiTask, type Purpose } from "./types"

/**
 * One native AI run: eligibility -> worst-case reservation under the ceilings (atomic) -> provider call -> settlement
 * from the provider's usage -> suspension check. Every outcome is recorded in the ledger; failures and refusals are
 * returned as they are and the caller falls back to the deterministic Sedra result.
 */
export type Tenant = BusinessRef
export type RunRequest = Omit<AiTask, "run_id" | "tenant_id"> & {
  trigger: { type: "person" | "assistant" | "schedule" | "system"; id: string | null }
  assignment_id?: string | null
  /** Living Office specialist the run works for (cost by specialist). */
  specialist?: string | null
  request_id?: string | null
  timeout_ms?: number
}
export type Outcome =
  | { status: "completed" | "refused"; result: AiResult; run: RunRow; fallback: false; warning?: number | null }
  | { status: "failed"; error: string; run: RunRow; fallback: true; warning?: number | null }
  | { status: "unavailable" | "denied"; reason: Denial | "unknown_model" | "invalid_purpose" | "provider_unavailable"; run: null; fallback: true }

export async function executeNative(d: { store: LedgerStore; provider: AiProvider; tenant: Tenant; now?: Date; env?: Record<string, string | undefined> }, req: RunRequest): Promise<Outcome> {
  const env = d.env ?? process.env
  if (!PURPOSES.includes(req.purpose as Purpose)) return { status: "denied", reason: "invalid_purpose", run: null, fallback: true }
  const control = await d.store.control()
  const e = eligibility(control, d.tenant, env)
  if (e) return { status: "unavailable", reason: e, run: null, fallback: true }
  // A provider that cannot run (no key, not production, no client) is checked before anything is reserved or charged.
  if (d.provider.unavailable?.()) return { status: "unavailable", reason: "provider_unavailable", run: null, fallback: true }

  const model = d.provider.modelFor(req.route)
  let estimate: number
  try {
    estimate = worstCase(model, estimateTokens(req.system, JSON.stringify(req.tools), ...req.messages.map((m) => m.text), JSON.stringify(req.output_schema ?? "")), req.max_output_tokens, control.model_prices)
  } catch {
    return { status: "denied", reason: "unknown_model", run: null, fallback: true }
  }
  const period = periodOf(d.now ?? new Date())
  const { decision, run } = await d.store.reserve(
    { tenant_id: d.tenant.id, period, purpose: req.purpose, assignment_id: req.assignment_id ?? null, specialist: req.specialist ?? null, trigger_type: req.trigger.type, trigger_id: req.trigger.id, provider: d.provider.id, simulated: !!d.provider.simulated, model, effort: req.effort, reserved_usd_e4: estimate, request_id: req.request_id ?? null },
    (totals) => admit(control, d.tenant, totals, estimate, env)
  )
  if (!decision.ok || !run) {
    const no = decision as { ok: false; reason: Denial; suspend?: string }
    if (no.suspend && !d.provider.simulated) await d.store.suspend(no.suspend)
    return { status: "denied", reason: no.reason, run: null, fallback: true }
  }

  await d.store.markRunning(run.id)
  const started = Date.now()
  let settled: RunRow
  let out: Outcome
  try {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), req.timeout_ms ?? 120_000)
    let res: AiResult
    try {
      res = await d.provider.run({ ...req, run_id: run.id, tenant_id: d.tenant.id } as AiTask, { signal: ac.signal })
    } finally {
      clearTimeout(timer)
    }
    // Actual cost: the provider's usage fields times the configured per-model prices (estimates are pre-flight only).
    const actual = costOf(model, res.usage, control.model_prices)
    settled = await d.store.settle(run.id, {
      status: res.status === "refused" ? "refused" : res.status === "failed" ? "failed" : "succeeded", actual_usd_e4: actual,
      input_tokens: res.usage.input_tokens, output_tokens: res.usage.output_tokens, cache_read_tokens: res.usage.cache_read_input_tokens, cache_write_tokens: res.usage.cache_creation_input_tokens,
      runtime_ms: Date.now() - started, provider_request_id: res.provider_request_id, stop_reason: res.stop_reason, error: res.error ?? null,
    })
    out = res.status === "failed" ? { status: "failed", error: res.error ?? "provider_failed", run: settled, fallback: true } : { status: res.status, result: res, run: settled, fallback: false }
  } catch (err: any) {
    // Usage unknown (timeout, network): charge the whole reservation, never less.
    settled = await d.store.settle(run.id, { status: "failed", actual_usd_e4: run.reserved_usd_e4, runtime_ms: Date.now() - started, error: String(err?.code ?? err?.message ?? "error").slice(0, 200) })
    out = { status: "failed", error: settled.error ?? "error", run: settled, fallback: true }
  }
  const committed = (await d.store.totals(period, d.tenant.id, !!d.provider.simulated)).platform_committed_usd_e4
  const s = shouldSuspend(control, committed)
  // Simulated (fake) activity never suspends or warns about real credits.
  if (s && !d.provider.simulated) await d.store.suspend(s)
  const level = warningLevel(control, committed)
  const warning = level != null && !d.provider.simulated && (await d.store.warn(level, period)) ? level : null
  return { ...out, warning } as Outcome
}

/** Whether native execution is available to a business right now (used for capability reporting; no amounts spent). */
export async function nativeAvailability(c: any, tenantId: string, o: { store?: LedgerStore; env?: Record<string, string | undefined> } = {}) {
  const store = o.store ?? new PgLedgerStore(c)
  let control
  try {
    control = await store.control()
  } catch {
    return { available: false, reason: "unavailable" as const }
  }
  let tenant: any = null
  try { tenant = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId) } catch { /* not found: not allowed */ }
  const why = eligibility(control, { id: tenantId, is_test_business: isTestBusiness(tenant), suspended: tenant?.status === "suspended" }, o.env ?? process.env)
  return why ? { available: false, reason: why } : { available: true as const, reason: null }
}
