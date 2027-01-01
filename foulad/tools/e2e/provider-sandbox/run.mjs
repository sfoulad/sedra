#!/usr/bin/env node
/**
 * Provider sandbox acceptance runner (Core). A SEPARATE runner: gateways-acceptance.mjs and
 * gateways-sandbox-acceptance.mjs keep their local-only restrictions untouched; this runner only starts them (in
 * standin mode) and reports their checks against provider-independent scenarios.
 *
 *   node run.mjs                              plan mode (default): lists what it WOULD do. No network. This is what CI runs.
 *   node run.mjs --mode=standin               runs the existing local stand-in suites (loopback backend, no provider contacted)
 *   node run.mjs --mode=provider              preflight for a run against provider TEST hosts; refused in CI. Executors are
 *                                             not enabled yet (no credentials exist): it records the preflight only.
 *   --providers=tap,credimax,benefit   --out=<evidence.json>   --env-file=<gitignored local file>
 *
 * Exit: 0 ok, 1 a scenario failed, 2 refused by the safety guard or bad usage.
 * Evidence is JSON without secrets and is labelled with its target (plan | local-standin | provider-sandbox).
 * Never run against a provider from CI. See foulad/docs/provider-sandbox-runner.md.
 */
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { AREAS, SCENARIOS, resolve } from "./scenarios.mjs"
import { LIFECYCLES, NEED_REASONS, PROVIDER_SPECS } from "./providers.mjs"
import { CREDENTIAL_VARS, PROVIDERS, evaluateEnvironment, installNetworkGuard, loadEnvFile } from "./guard.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const E2E = path.resolve(HERE, "..")
export const TARGETS = Object.freeze({ plan: "plan", standin: "local-standin", provider: "provider-sandbox" })
export const STANDIN_SCRIPTS = Object.freeze(["gateways-acceptance.mjs", "gateways-sandbox-acceptance.mjs"])

/** What the runner would do: one entry per scenario and provider, each resolved to run or skip with a reason. */
export function buildPlan({ providers = PROVIDERS } = {}) {
  const entries = []
  for (const s of SCENARIOS) for (const p of providers) {
    const spec = PROVIDER_SPECS[p]
    const d = resolve(s, p, spec, { lifecycles: LIFECYCLES, needs: NEED_REASONS })
    entries.push({
      scenario: s.id, area: s.area, provider: p, lifecycle: spec.lifecycle, decision: d.status, reason: d.reason ?? null,
      ...(d.conditional ? { conditional_on: d.conditional, note: NEED_REASONS[d.conditional] } : {}),
      steps: s.steps, standin_checks: (s.standin[p] ?? []).length,
    })
  }
  return entries
}

/** Parses the `ok` and `FAIL` lines of a stand-in suite. Failure messages are never copied anywhere: results carry fixed wording only. */
export function parseStandinOutput(text) {
  const out = []
  for (const line of String(text).split("\n")) {
    const m = /^\s*(ok|FAIL)\s+(.*)$/.exec(line)
    if (m) out.push({ ok: m[1] === "ok", name: m[2] })
  }
  return out
}

/** Maps stand-in check lines to a scenario's result for one provider. */
export function standinResult(scenario, provider, checks) {
  const patterns = scenario.standin[provider] ?? []
  if (!patterns.length) return { status: "skipped", reason: "No local stand-in check covers this scenario" }
  let seen = 0
  for (const re of patterns) {
    const hit = checks.filter((c) => re.test(c.name))
    if (!hit.length) return { status: "skipped", reason: "The covering stand-in check was not observed in this run" }
    if (hit.some((c) => !c.ok)) return { status: "failed", reason: "A covering stand-in check failed" }
    seen++
  }
  return { status: "passed", reason: `${seen} stand-in check pattern(s) passed` }
}

/** Starts the existing local stand-in suites one after the other. Returns one record per suite; never throws. */
export function runStandins(env, backend) {
  const out = []
  for (const script of STANDIN_SCRIPTS) {
    const childEnv = { PATH: process.env.PATH, BASE_URL: backend }
    for (const k of ["DEV_AUTH_SECRET", "SECRETS", "SUPERADMIN_EMAIL"]) if (env[k]) childEnv[k] = env[k]
    const r = spawnSync(process.execPath, [path.join(E2E, script)], { cwd: E2E, env: childEnv, encoding: "utf8", timeout: 15 * 60_000 })
    out.push({ script, status: r.status, error: r.error ? (r.error.code ?? "spawn_error") : r.signal ? `signal_${r.signal}` : null, checks: parseStandinOutput(r.stdout ?? "") })
  }
  return out
}

/**
 * What the stand-in suites did, for the evidence: exit status and counts per suite, and the failures that no
 * scenario accounts for. A suite that exited non-zero, timed out, failed to start or produced no checks makes the run fail.
 */
export function summariseSuites(suites) {
  const mapped = SCENARIOS.flatMap((s) => Object.values(s.standin).flat())
  const rows = suites.map((x) => ({
    script: x.script, exit_status: x.status ?? null, error: x.error ?? null,
    checks_ok: x.checks.filter((c) => c.ok).length, checks_failed: x.checks.filter((c) => !c.ok).length,
  }))
  const unmapped_failures = suites.flatMap((x) => x.checks).filter((c) => !c.ok && !mapped.some((re) => re.test(c.name))).length
  const problems = rows.filter((r) => r.exit_status !== 0 || r.error || r.checks_ok + r.checks_failed === 0).length
  return { rows, unmapped_failures, failed: problems > 0 || unmapped_failures > 0 }
}

const git = (args) => { try { const r = spawnSync("git", args, { cwd: HERE, encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : "unavailable" } catch { return "unavailable" } }

/** Every credential value present in env, used only to prove the evidence does not contain one. */
const credentialValues = (env) => Object.values(CREDENTIAL_VARS).flatMap((c) => [...c.required, ...c.optional]).map((n) => env[n]).filter((v) => typeof v === "string" && v.length >= 4)
const GENERIC_SECRET = /\b(?:sk|pk)_(?:test|live)_[A-Za-z0-9]+|\b(?:basic|bearer)\s+[A-Za-z0-9+/=._-]{8,}/i

/** Throws when the serialised evidence holds a known credential value or a secret-shaped string. Never prints either. */
export function assertNoSecrets(json, env) {
  if (credentialValues(env).some((v) => json.includes(v)) || GENERIC_SECRET.test(json)) throw new Error("evidence refused: it would contain secret material")
}

export function buildEvidence({ mode, env, guard, results, suites = null, merchants = guard.merchants, runId = crypto.randomUUID(), now = new Date() }) {
  const count = (s) => results.filter((r) => r.status === s).length
  const areas = Object.fromEntries(AREAS.map((a) => [a, results.filter((r) => r.area === a).length]))
  return {
    schema: "provider-sandbox-evidence/1",
    run_id: runId,
    target: TARGETS[mode],
    mode,
    at: now.toISOString(),
    commit: git(["rev-parse", "HEAD"]),
    provider_contacted: false, // no mode contacts a provider in this build; provider mode records the preflight only
    ci: !!(env.CI || env.GITHUB_ACTIONS),
    merchants, // the merchants that actually ran; the stand-in suites always use qa-shop
    merchants_requested: guard.merchants,
    ...(suites ? { suites } : {}),
    providers: guard.providers,
    credentials_present: Object.fromEntries(guard.providers.flatMap((p) => [...CREDENTIAL_VARS[p].required, ...CREDENTIAL_VARS[p].optional].map((n) => [n, !!env[n]]))),
    guard: { passed: true, refusals: 0 },
    totals: { scenarios: results.length, planned: count("planned"), passed: count("passed"), failed: count("failed"), skipped: count("skipped"), not_executed: count("not_executed") },
    areas,
    results,
  }
}

export async function main(argv, processEnv = process.env, { suiteRunner = runStandins } = {}) {
  const arg = (n) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3)
  const mode = arg("mode") ?? "plan"
  const providers = (arg("providers") ?? PROVIDERS.join(",")).split(",").map((s) => s.trim()).filter(Boolean)
  let env = { ...processEnv }
  const file = arg("env-file") ?? env.SEDRA_SANDBOX_ENV_FILE
  if (file && mode !== "plan") {
    const loaded = loadEnvFile(file)
    if (loaded.refusals.length) return refused(loaded.refusals)
    env = { ...loaded.values, ...env } // the process environment wins
  }
  const guard = evaluateEnvironment({ env, mode, providers })
  if (!guard.ok) return refused(guard.refusals)

  const backend = env.SEDRA_SANDBOX_BACKEND_URL || "http://localhost:9000"
  // Plan mode: nothing is reachable. Other modes: only the loopback backend (and, for provider mode, allowlisted test hosts).
  const release = installNetworkGuard(mode === "plan" ? {} : { backend, providers: mode === "provider" ? guard.providers : [] })
  let results, suites = null
  try {
    const plan = buildPlan({ providers: guard.providers })
    if (mode === "plan") results = plan.map((e) => ({ ...e, status: e.decision === "run" ? "planned" : "skipped" }))
    else if (mode === "provider") results = plan.map((e) => ({ ...e, status: e.decision === "run" ? "not_executed" : "skipped", ...(e.decision === "run" ? { reason: "Provider-sandbox executors are not enabled in this build; the preflight passed" } : {}) }))
    else {
      const ran = suiteRunner(env, backend)
      suites = summariseSuites(ran)
      const checks = ran.flatMap((x) => x.checks)
      results = plan.map((e) => {
        if (e.decision !== "run") return { ...e, status: "skipped" }
        const s = SCENARIOS.find((x) => x.id === e.scenario)
        return { ...e, ...standinResult(s, e.provider, checks) }
      })
    }
  } finally { release() }

  for (const r of results) console.log(`${mode.toUpperCase()} ${r.provider} ${r.scenario}: ${r.status}${r.reason ? ` (${r.reason})` : ""}`)
  const evidence = buildEvidence({ mode, env, guard, results, suites, merchants: mode === "standin" ? ["qa-shop"] : guard.merchants })
  const json = JSON.stringify(evidence, null, 2)
  try { assertNoSecrets(json, env) } catch (e) { console.error(e.message); return 2 }
  const out = arg("out") ?? (env.SEDRA_SANDBOX_EVIDENCE_DIR ? path.join(env.SEDRA_SANDBOX_EVIDENCE_DIR, `provider-sandbox-${evidence.target}-${evidence.run_id}.json`) : null)
  if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, json + "\n", { mode: 0o600 }); console.log(`evidence: ${out}`) }
  console.log(JSON.stringify({ target: evidence.target, ...evidence.totals }))
  return results.some((r) => r.status === "failed") || suites?.failed ? 1 : 0
}

function refused(refusals) {
  for (const r of refusals) console.error(`REFUSED ${r.code}: ${r.subject} - ${r.message}`)
  return 2
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)))
