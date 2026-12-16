// Offline test of foulad/tools/ops/qa-evidence.mjs: node --test foulad/tools/ops/qa-evidence.test.mjs
// The end-to-end test against the skill's evidence.py runs only when QG_SCRIPTS points at the skill's scripts/ folder.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { execFileSync, spawnSync } from "node:child_process"
import { fromJestJson, fromJestLog, sum, guard, buildOverlay, main, MAIN_REF } from "./qa-evidence.mjs"

const script = join(dirname(fileURLToPath(import.meta.url)), "qa-evidence.mjs")
const SHA = "a".repeat(40)
const okJson = (over = {}) =>
  JSON.stringify({ success: true, numTotalTestSuites: 2, numPassedTestSuites: 2, numFailedTestSuites: 0, numRuntimeErrorTestSuites: 0,
    numTotalTests: 11, numPassedTests: 10, numFailedTests: 0, numPendingTests: 1, numTodoTests: 0, ...over })
const ciEnv = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: MAIN_REF, GITHUB_SHA: SHA }
const good = () => sum([fromJestJson(okJson())])
const tmp = () => mkdtempSync(join(tmpdir(), "qa-evidence-test-"))

test("jest --json counts are read as they are, pending counted as skipped", () => {
  const r = fromJestJson(okJson())
  assert.deepEqual(r.tests, { total: 11, passed: 10, failed: 0, skipped: 1 })
  assert.deepEqual(r.suites, { total: 2, passed: 2, failed: 0 })
})

test("a failed, runtime-error or non-jest json is refused", () => {
  assert.throws(() => fromJestJson(okJson({ success: false })), /success=false/)
  assert.throws(() => fromJestJson(okJson({ numRuntimeErrorTestSuites: 1 })), /failed to run/)
  assert.throws(() => fromJestJson("{}"), /not a jest --json result/)
  assert.throws(() => fromJestJson("nope"), /not valid JSON/)
})

test("jest summary lines are parsed, including the skipped-first order", () => {
  const log = "PASS a\nTest Suites: 231 passed, 231 total\nTests:       1 skipped, 3391 passed, 3392 total\nTime: 5 s\n"
  const r = fromJestLog(log)
  assert.deepEqual(r.suites, { total: 231, passed: 231, failed: 0 })
  assert.deepEqual(r.tests, { total: 3392, passed: 3391, failed: 0, skipped: 1 })
})

test("a log without a summary or with failures is refused", () => {
  assert.throws(() => fromJestLog("PASS a\n"), /did not finish/)
  assert.throws(() => fromJestLog("Test Suites: 1 failed, 1 total\nTests: 2 failed, 1 passed, 3 total\n"), /failed/)
})

test("a green push to foulad/main is allowed", () => {
  assert.deepEqual(guard({ suite: "backend-unit", context: "ci", commit: SHA, result: good(), env: ciEnv }), [])
})

test("CI never records from a pull request, another branch, another sha, or outside Actions", () => {
  const g = (env) => guard({ suite: "backend-unit", context: "ci", commit: SHA, result: good(), env: { ...ciEnv, ...env } }).join(";")
  assert.match(g({ GITHUB_EVENT_NAME: "pull_request" }), /push event/)
  assert.match(g({ GITHUB_REF: "refs/heads/feat/x" }), /foulad\/main/)
  assert.match(g({ GITHUB_REF: "refs/pull/1/merge" }), /foulad\/main/)
  assert.match(g({ GITHUB_SHA: "b".repeat(40) }), /sha of this workflow run/)
  assert.match(g({ GITHUB_ACTIONS: "false" }), /only inside GitHub Actions/)
})

test("failures, zero tests, a wrong file count and a partial suite from CI are refused", () => {
  const base = { suite: "backend-unit", context: "ci", commit: SHA, env: ciEnv }
  const failing = sum([{ files: 1, suites: { total: 1, passed: 0, failed: 1 }, tests: { total: 2, passed: 1, failed: 1, skipped: 0 } }])
  assert.match(guard({ ...base, result: failing }).join(";"), /failures/)
  const empty = sum([{ files: 1, suites: { total: 0, passed: 0, failed: 0 }, tests: { total: 0, passed: 0, failed: 0, skipped: 0 } }])
  assert.match(guard({ ...base, result: empty }).join(";"), /no tests/)
  assert.match(guard({ ...base, result: good(), expectFiles: 4 }).join(";"), /expected 4/)
  assert.match(guard({ ...base, suite: "backend-http-integration-partial", result: good() }).join(";"), /partial/)
  assert.match(guard({ ...base, suite: "nope", result: good() }).join(";"), /unknown suite/)
})

test("a local context is refused inside GitHub Actions, and allowed outside", () => {
  const l = (env) => guard({ suite: "backend-http-integration-partial", context: "local", commit: SHA, result: good(), env })
  assert.deepEqual(l({}), [])
  assert.match(l({ GITHUB_ACTIONS: "true" }).join(";"), /refused inside GitHub Actions/)
})

test("the overlay policy is non-production, fingerprints tests, and holds only the one suite", () => {
  const o = buildOverlay({ schema_version: "1.0.0", evidence: { validity_days: { ci: 30 } }, projects: { "sedra-core": { registry: "r" } } }, "backend-unit")
  const p = o.projects["sedra-core"]
  assert.equal(p.suite_defaults.kind, "ci_suite")
  assert.deepEqual(Object.keys(p.suites), ["backend-unit"])
  assert.ok(!p.suite_defaults.exclude.some((e) => /spec|__tests__|integration-tests/.test(e)))
})

test("the CLI refuses a PR context with exit 3 and writes nothing", () => {
  const dir = tmp()
  execFileSync("git", ["init", "-q", dir])
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"])
  writeFileSync(join(dir, "r.json"), okJson())
  const out = join(dir, "out.json")
  const r = spawnSync("node", [script, "--suite", "backend-unit", "--context", "ci", "--checkout", dir, "--jest-json", join(dir, "r.json"), "--emit", out],
    { encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" } })
  assert.equal(r.status, 3)
  assert.match(r.stderr, /pull requests never record evidence/)
  assert.ok(!existsSync(out))
})

test("the CLI emits a result for a green push and the publisher side re-validates it", () => {
  const dir = tmp()
  execFileSync("git", ["init", "-q", dir])
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"])
  const sha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  writeFileSync(join(dir, "r.json"), okJson())
  const out = join(dir, "out.json")
  const env = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: MAIN_REF, GITHUB_SHA: sha }
  const r = main(["--suite", "backend-unit", "--context", "ci", "--checkout", dir, "--jest-json", join(dir, "r.json"), "--emit", out], env)
  assert.equal(r.status, "ok")
  const rec = JSON.parse(readFileSync(out, "utf8"))
  assert.equal(rec.schema, "sedra-qa-result/1")
  assert.equal(rec.ref, MAIN_REF)
  assert.deepEqual(main(["--from-result", out, "--checkout", dir], {}).tests, rec.tests)
  writeFileSync(out, JSON.stringify({ ...rec, ref: "refs/heads/feat/x" }))
  assert.throws(() => main(["--from-result", out, "--checkout", dir], {}), /foulad\/main/)
})

const QG = process.env.QG_SCRIPTS
test("end to end through evidence.py: records once, then reports already-recorded", { skip: !QG }, () => {
  const dir = tmp()
  const run = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" })
  execFileSync("git", ["init", "-q", dir])
  execFileSync("mkdir", ["-p", join(dir, "foulad/apps/backend/src")])
  writeFileSync(join(dir, "foulad/apps/backend/src/a.ts"), "export {}\n")
  run("add", "."); run("commit", "-q", "-m", "x")
  writeFileSync(join(dir, "unit.log"), "Test Suites: 3 passed, 3 total\nTests:       1 skipped, 9 passed, 10 total\n")
  const registry = join(dir, "evidence.jsonl")
  const args = ["--suite", "backend-unit", "--context", "local", "--checkout", dir, "--jest-log", join(dir, "unit.log"), "--registry", registry,
    "--qg-scripts", QG, "--session", "test-session", "--label", "t"]
  const first = main(args, {})
  assert.equal(first.registry.status, "recorded")
  const e = JSON.parse(readFileSync(registry, "utf8").trim())
  assert.equal(e.kind, "suite"); assert.equal(e.outcome, "pass"); assert.equal(e.passed, 9); assert.equal(e.total, 10); assert.equal(e.skipped, 1)
  assert.equal(e.target, "local-postgres16-fake-providers"); assert.match(e.fingerprint, /^sha256:[0-9a-f]{64}$/)
  assert.equal(main(args, {}).registry.status, "already-recorded")
  assert.equal(readFileSync(registry, "utf8").trim().split("\n").length, 1)
})
