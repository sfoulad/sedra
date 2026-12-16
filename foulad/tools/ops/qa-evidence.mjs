#!/usr/bin/env node
// Turns a SUCCESSFUL jest run into a quality-gates evidence entry (sedra-quality-gates, schema 1.x), or refuses.
// It never invents a number: counts come from jest's own machine-readable output (`jest --json`) or, for runs that were
// not started with --json, from jest's printed summary lines. It writes nothing for a failed, empty or runtime-error run.
//
// Two outputs, independent of each other:
//   --emit FILE      a small result record (JSON). Needs no registry, no policy and no secret: this is all foulad-ci does,
//                    and only for a push to foulad/main (see the `qa-evidence` job).
//   --registry FILE  appends a registry entry through the skill's evidence.py (it owns the fingerprint and the entry schema;
//                    nothing of them is copied here). Needs --qg-scripts DIR (the skill's scripts/ folder) and --session.
//                    A fingerprint that already has reusable PASS evidence is not recorded again.
//
// Usage:
//   node qa-evidence.mjs --suite backend-unit --context ci --commit <sha> --checkout <repo> --jest-json unit.json --emit r.json
//   node qa-evidence.mjs --suite backend-http-integration-partial --context local --commit <sha> --checkout <repo> \
//        --jest-log a.log b.log --registry qa/evidence.jsonl --qg-scripts <skill>/scripts --session <id> --label "..."
//   node qa-evidence.mjs --from-result r.json --checkout <repo> --registry ... --qg-scripts ... --session ...   (publisher side)
// Exit: 0 recorded, emitted or already recorded; 3 refused (nothing written); 64 usage error.
import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

export const PROJECT = "sedra-core"
export const MAIN_REF = "refs/heads/foulad/main"
// The suites this script may record. They are not in the skill's policy.json (which lists only the production suites),
// so an overlay policy is built at run time (buildOverlay); the canonical policy is only read for schema_version and
// validity_days. Adding them to policy.json is the owner's follow-up (sfoulad/sedra-agent-skills).
export const SUITES = {
  "backend-unit": { partial: false },
  "backend-http-integration": { partial: false }, // every integration-tests/http spec (the four CI shards together)
  "backend-http-integration-partial": { partial: true }, // a hand-picked subset: never reusable as the whole suite
}
export const TARGETS = {
  ci: "github-actions-postgres16-redis7-fake-providers",
  local: "local-postgres16-fake-providers",
}
const WHERE = { ci: "github-actions", local: "cloud-session" }

class Refused extends Error {}
export const refuse = (m) => {
  throw new Refused(m)
}

// ---- reading results -------------------------------------------------------------------------------------------------

const zero = () => ({ files: 0, suites: { total: 0, passed: 0, failed: 0 }, tests: { total: 0, passed: 0, failed: 0, skipped: 0 } })

/** One `jest --json` document. Runtime errors (a suite that failed to run) and success=false refuse the whole result. */
export function fromJestJson(text, name = "jest json") {
  let j
  try {
    j = JSON.parse(text)
  } catch {
    refuse(`${name} is not valid JSON`)
  }
  for (const k of ["numTotalTestSuites", "numPassedTestSuites", "numFailedTestSuites", "numTotalTests", "numPassedTests", "numFailedTests"])
    if (!Number.isInteger(j[k])) refuse(`${name} lacks ${k}: not a jest --json result`)
  if (j.success !== true) refuse(`${name} reports success=false`)
  if ((j.numRuntimeErrorTestSuites ?? 0) > 0) refuse(`${name} has ${j.numRuntimeErrorTestSuites} suite(s) that failed to run`)
  return {
    files: 1,
    suites: { total: j.numTotalTestSuites, passed: j.numPassedTestSuites, failed: j.numFailedTestSuites },
    tests: { total: j.numTotalTests, passed: j.numPassedTests, failed: j.numFailedTests, skipped: (j.numPendingTests ?? 0) + (j.numTodoTests ?? 0) },
  }
}

const countsOf = (line) => {
  const c = { failed: 0, skipped: 0, todo: 0, passed: 0, total: 0 }
  for (const m of line.matchAll(/(\d+) (failed|skipped|todo|passed|total)\b/g)) c[m[2]] = Number(m[1])
  return c
}

/** jest's printed summary ("Test Suites:" and "Tests:" lines) when the run was not started with --json. */
export function fromJestLog(text, name = "jest log") {
  const lines = text.split("\n")
  const last = (re) => lines.filter((l) => re.test(l)).pop()
  const s = last(/^Test Suites:/)
  const t = last(/^Tests:/)
  if (!s || !t) refuse(`${name} has no jest "Test Suites:" and "Tests:" summary lines (the run did not finish)`)
  const suites = countsOf(s)
  const tests = countsOf(t)
  if (suites.failed > 0) refuse(`${name}: ${suites.failed} suite(s) failed`)
  if (tests.failed > 0) refuse(`${name}: ${tests.failed} test(s) failed`)
  return {
    files: 1,
    suites: { total: suites.total, passed: suites.passed, failed: suites.failed },
    tests: { total: tests.total, passed: tests.passed, failed: tests.failed, skipped: tests.skipped + tests.todo },
  }
}

export function sum(results) {
  const r = zero()
  for (const x of results) {
    r.files += x.files
    for (const k of ["total", "passed", "failed"]) r.suites[k] += x.suites[k]
    for (const k of ["total", "passed", "failed", "skipped"]) r.tests[k] += x.tests[k]
  }
  return r
}

// ---- guards ----------------------------------------------------------------------------------------------------------

/** Every reason NOT to record. An empty list means the run may be recorded. Pure: environment is passed in. */
export function guard({ suite, context, commit, result, expectFiles, env = {} }) {
  const problems = []
  if (!SUITES[suite]) problems.push(`unknown suite '${suite}' (known: ${Object.keys(SUITES).join(", ")})`)
  if (!["ci", "local"].includes(context)) problems.push(`--context must be ci or local, not '${context}'`)
  if (!/^[0-9a-f]{40}$/.test(commit || "")) problems.push("the commit must resolve to a full 40-character sha")
  if (context === "ci") {
    if (env.GITHUB_ACTIONS !== "true") problems.push("context ci runs only inside GitHub Actions")
    if (env.GITHUB_EVENT_NAME !== "push") problems.push(`context ci needs a push event, got '${env.GITHUB_EVENT_NAME ?? "none"}' (pull requests never record evidence)`)
    if (env.GITHUB_REF !== MAIN_REF) problems.push(`context ci needs ${MAIN_REF}, got '${env.GITHUB_REF ?? "none"}'`)
    if (env.GITHUB_SHA !== commit) problems.push("the commit is not the sha of this workflow run")
    if (SUITES[suite]?.partial) problems.push("a partial suite is never recorded from CI")
  } else if (env.GITHUB_ACTIONS === "true") {
    problems.push("context local is refused inside GitHub Actions")
  }
  if (expectFiles != null && result.files !== expectFiles) problems.push(`expected ${expectFiles} result file(s), got ${result.files}`)
  if (result.suites.failed > 0 || result.tests.failed > 0) problems.push("the run has failures")
  if (result.tests.total <= 0 || result.tests.passed <= 0) problems.push("the run executed no tests")
  if (result.tests.passed + result.tests.skipped !== result.tests.total) problems.push("passed + skipped does not equal total")
  if (result.suites.passed !== result.suites.total) problems.push("not every test suite passed")
  return problems
}

// ---- registry --------------------------------------------------------------------------------------------------------

/** The skill's policy reduced to the one project and suite: non-production kind, backend sources and tests fingerprinted. */
export function buildOverlay(base, suite) {
  return {
    schema_version: base.schema_version,
    evidence: base.evidence,
    projects: {
      [PROJECT]: {
        repo: "sfoulad/sedra",
        registry: base.projects?.[PROJECT]?.registry,
        default_level: base.projects?.[PROJECT]?.default_level ?? "R2",
        // Test code and fixtures are part of what ran, so they are NOT excluded (the production suites exclude them).
        suite_defaults: { kind: "ci_suite", include: ["foulad/apps/backend/**"], exclude: ["foulad/apps/backend/**/*.md"], reusable: true },
        suites: { [suite]: {} },
      },
    },
  }
}

function runEvidence(py, args) {
  const r = spawnSync("python3", ["-I", py, ...args], { encoding: "utf8" })
  let json = null
  try {
    json = JSON.parse(r.stdout.trim().split("\n").pop())
  } catch {}
  return { code: r.status, json, stderr: r.stderr }
}

export function record({ rec, qgScripts, registry, session, checkout, change, seconds, label }) {
  const py = join(qgScripts, "evidence.py")
  const policy = JSON.parse(readFileSync(join(qgScripts, "..", "policy.json"), "utf8"))
  const dir = mkdtempSync(join(tmpdir(), "qa-evidence-"))
  const overlay = join(dir, "policy.json")
  writeFileSync(overlay, JSON.stringify(buildOverlay(policy, rec.suite)))
  const common = ["--registry", registry, "--policy", overlay, "--project", PROJECT, "--checkout", checkout, "--commit", rec.commit,
    "--target", rec.target, "--config-epoch", "0", "--suite", rec.suite, "--session", session]
  // check first: a fingerprint that already has reusable PASS evidence is not recorded a second time.
  const c = runEvidence(py, ["check", ...common])
  if (c.code === 0 && c.json?.status === "reusable") return { status: "already-recorded", evidence: c.json.evidence, fingerprint: c.json.fingerprint }
  const args = ["record", ...common, "--kind", "suite", "--exit", "0", "--passed", String(rec.tests.passed), "--total", String(rec.tests.total),
    "--skipped", String(rec.tests.skipped), "--label", label, "--where", rec.where, "--validity", "ci", "--source", rec.source]
  if (change) args.push("--change", change)
  if (seconds != null) args.push("--seconds", String(seconds))
  const r = runEvidence(py, args)
  if (r.code !== 0 || r.json?.status !== "recorded") throw new Error(`evidence.py record failed (${r.code}): ${r.stderr || JSON.stringify(r.json)}`)
  return r.json
}

// ---- CLI -------------------------------------------------------------------------------------------------------------

export function parseArgs(argv) {
  const o = { jestJson: [], jestLog: [] }
  const multi = new Set(["--jest-json", "--jest-log"])
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (!k.startsWith("--")) throw new Error(`unexpected argument ${k}`)
    const key = k.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    if (multi.has(k)) {
      while (argv[i + 1] && !argv[i + 1].startsWith("--")) o[key].push(argv[++i])
    } else o[key] = argv[++i]
  }
  return o
}

export function main(argv, env = process.env) {
  const o = parseArgs(argv)
  let rec
  if (o.fromResult) {
    rec = JSON.parse(readFileSync(o.fromResult, "utf8"))
    if (rec.schema !== "sedra-qa-result/1" || rec.outcome !== "pass") refuse("not a passing sedra-qa-result/1 record")
    // The record's own provenance must satisfy the same guard (a result emitted outside foulad/main never validates).
    const problems = guard({ suite: rec.suite, context: rec.context, commit: rec.commit, result: rec, expectFiles: null,
      env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: rec.event, GITHUB_REF: rec.ref, GITHUB_SHA: rec.commit } })
    if (rec.context !== "ci" && rec.context !== "local") problems.push("bad context")
    if (problems.length) refuse(problems.join("; "))
  } else {
    if (!o.suite || !o.context || !o.checkout) throw new Error("--suite, --context and --checkout are required")
    const parts = [...o.jestJson.map((f) => fromJestJson(readFileSync(f, "utf8"), f)), ...o.jestLog.map((f) => fromJestLog(readFileSync(f, "utf8"), f))]
    if (!parts.length) throw new Error("give --jest-json or --jest-log files")
    const result = sum(parts)
    const commit = execFileSync("git", ["-C", o.checkout, "rev-parse", o.commit || env.GITHUB_SHA || "HEAD"], { encoding: "utf8" }).trim()
    const problems = guard({ suite: o.suite, context: o.context, commit, result, expectFiles: o.expectFiles != null ? Number(o.expectFiles) : null, env })
    if (problems.length) refuse(problems.join("; "))
    rec = {
      schema: "sedra-qa-result/1", outcome: "pass", suite: o.suite, context: o.context, commit, ...result,
      target: o.target || TARGETS[o.context], where: WHERE[o.context],
      source: [...o.jestJson, ...o.jestLog].map((f) => f.split("/").pop()).join(",").slice(0, 200),
      event: env.GITHUB_EVENT_NAME ?? null, ref: env.GITHUB_REF ?? null,
      run_url: env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null,
    }
  }
  const out = { status: "ok", suite: rec.suite, commit: rec.commit, suites: rec.suites, tests: rec.tests }
  if (o.emit) writeFileSync(o.emit, JSON.stringify(rec, null, 2) + "\n")
  if (o.registry) {
    if (!o.qgScripts || !o.session) throw new Error("--registry needs --qg-scripts and --session")
    out.registry = record({ rec, qgScripts: o.qgScripts, registry: o.registry, session: o.session, checkout: o.checkout, change: o.change,
      seconds: o.seconds, label: o.label || `${rec.context}-${rec.commit.slice(0, 10)}` })
  }
  return out
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))))
  } catch (e) {
    const refused = e instanceof Refused
    console.error(`${refused ? "refused" : "error"}: ${e.message}`)
    process.exit(refused ? 3 : 64)
  }
}
