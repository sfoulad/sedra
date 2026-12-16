/**
 * Fixture tests for quality-enforce.mjs: a throwaway git repository with one passing and several deliberately failing
 * R3 changes, run through the same collect() + decide() path the workflow uses. Offline.
 *
 *   node --test tools/guard/quality-enforce.test.mjs
 */
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { collect, decide } from "./quality-enforce.mjs"

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "quality-enforce.mjs")
const dir = mkdtempSync(join(tmpdir(), "qe-"))
const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim()
const put = (p, c) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c) }
const AUTHZ = "foulad/apps/backend/src/lib/foulad/authz-guard.ts"
const BILL = "foulad/apps/backend/src/modules/billing/service.ts"
const NEG_TEST = "foulad/apps/backend/src/lib/foulad/__tests__/authz-guard.spec.ts"
const POS_TEST = "foulad/apps/backend/src/modules/billing/__tests__/service.spec.ts"

git("init", "-q", "-b", "main"); git("config", "user.email", "fx@example.invalid"); git("config", "user.name", "fx")
put(AUTHZ, "export const a = 1\n"); put(BILL, "export const b = 1\n"); put("foulad/docs/x.md", "x\n")
git("add", "-A"); git("commit", "-qm", "base"); const base = git("rev-parse", "HEAD")
function change(name, edit) {
  git("checkout", "-q", "-b", name, base); edit(); git("add", "-A"); git("commit", "-qm", name); return git("rev-parse", "HEAD")
}
const heads = {
  docs: change("docs", () => put("foulad/docs/x.md", "y\n")),
  authNoTests: change("auth-no-tests", () => put(AUTHZ, "export const a = 2\n")),
  moneyPositiveOnly: change("money-positive", () => {
    put(BILL, "export const b = 2\n"); put(POS_TEST, 'it("charges", () => { expect(charge(5)).toBe(5) })\n')
  }),
  authWithNegative: change("auth-negative", () => {
    put(AUTHZ, "export const a = 3\n"); put(NEG_TEST, 'it("rejects cross-tenant", async () => { await expect(call()).rejects.toThrow("403") })\n')
  }),
  depChange: change("dep", () => { put(AUTHZ, "export const a = 4\n"); put("foulad/apps/mcp-gateway/package.json", "{}\n") }),
}
test.after(() => rmSync(dir, { recursive: true, force: true }))

const body = "Author-Session: Core-Dev\n"
const review = (head, extra = "", reviewer = "Guardian-Review", verdict = "approve") =>
  `Review text.\nIndependent-Review: head=${head} reviewer=${reviewer} verdict=${verdict}${extra ? " " + extra : ""}\n`
const run = (name, level, tags, comments = [], prBody = body) =>
  decide({ ...collect({ checkout: dir, base, head: heads[name] }), level, tags, prBody, comments })

test("passing fixture, docs only (R0): neutral pass", () => {
  const r = run("docs", "R0", ["docs"])
  assert.equal(r.ok, true); assert.equal(r.neutral, true)
})

test("passing fixture, R3 auth with an independent review at the head and a negative test: pass", () => {
  const h = heads.authWithNegative
  const r = run("authWithNegative", "R3", ["auth"], [review(h, `negative-tests=${NEG_TEST}`)])
  assert.deepEqual(r.problems, []); assert.equal(r.ok, true); assert.equal(r.neutral, false)
})

test("failing fixture 1, R3 auth change with no review evidence at all: fail", () => {
  const r = run("authNoTests", "R3", ["auth"])
  assert.equal(r.ok, false)
  assert.ok(r.problems.some((p) => /Independent-Review/.test(p)))
  assert.ok(r.problems.some((p) => /negative tests/.test(p)))
})

test("failing fixture 2, R3 payments change with a positive-only test and a review that names it: fail", () => {
  const h = heads.moneyPositiveOnly
  const r = run("moneyPositiveOnly", "R3", ["payments"], [review(h, `negative-tests=${POS_TEST}`)])
  assert.equal(r.ok, false)
  assert.ok(r.problems.some((p) => /negative tests/.test(p)))
})

test("failing fixture 3, review by the author's own session: fail", () => {
  const h = heads.authWithNegative
  const r = run("authWithNegative", "R3", ["auth"], [review(h, `negative-tests=${NEG_TEST}`, "core-dev")])
  assert.equal(r.ok, false)
})

test("failing fixture 4, review of an older head does not count: fail", () => {
  const r = run("authWithNegative", "R3", ["auth"], [review(heads.authNoTests, `negative-tests=${NEG_TEST}`)])
  assert.equal(r.ok, false)
  assert.ok(r.problems.some((p) => /exact head/.test(p)))
})

test("failing fixture 5, negative test file not part of the change: fail", () => {
  const h = heads.authWithNegative
  const r = run("authWithNegative", "R3", ["auth"], [review(h, "negative-tests=foulad/apps/backend/src/lib/foulad/__tests__/other.spec.ts")])
  assert.equal(r.ok, false)
})

test("R3 that changes a manifest needs dependency evidence for the head", () => {
  const h = heads.depChange
  const r1 = run("depChange", "R3", ["mcp-oauth"], [review(h, `negative-tests=${NEG_TEST}`)])
  assert.ok(r1.problems.some((p) => /Dependency-Evidence/.test(p)))
  const ev = `Dependency-Evidence: head=${h} result=verified\n`
  const r2 = decide({ ...collect({ checkout: dir, base, head: h }), level: "R3", tags: ["auth"], prBody: body + ev, comments: [review(h)] })
  assert.ok(!r2.problems.some((p) => /Dependency-Evidence/.test(p)))
})

test("R3 without an Author-Session line cannot establish independence: fail", () => {
  const h = heads.authWithNegative
  const r = run("authWithNegative", "R3", ["auth"], [review(h, `negative-tests=${NEG_TEST}`)], "no marker here")
  assert.equal(r.ok, false)
})

test("policy token unavailable: fail closed for anything not provably R0/R1, neutral for docs", () => {
  assert.equal(run("authNoTests", null, []).ok, false)
  const docs = run("docs", null, [])
  assert.equal(docs.ok, true); assert.equal(docs.neutral, true)
})

test("R2 is reported but never fails here", () => {
  assert.equal(run("authNoTests", "R2", ["application"]).ok, true)
})

test("CLI exit codes: 0 for pass, 1 for fail", () => {
  const input = (o) => { const f = join(dir, "in.json"); writeFileSync(f, JSON.stringify(o)); return f }
  const pass = spawnSync("node", [SCRIPT, input({ level: "R1", files: ["a.css"], head: "x" })], { encoding: "utf8" })
  const fail = spawnSync("node", [SCRIPT, input({ level: "R3", tags: ["auth"], files: ["a.ts"], head: "x" })], { encoding: "utf8" })
  assert.equal(pass.status, 0); assert.equal(fail.status, 1); assert.match(fail.stdout, /FAIL/)
})
