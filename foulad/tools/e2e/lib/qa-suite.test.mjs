// Offline: node --test lib/qa-suite.test.mjs (from foulad/tools/e2e)
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { suiteEmail, runRecord, QA_SUITE_EMAIL } from "./qa-suite.mjs"

test("suite identities use their own prefix, never qa-sedra-app-* or other reserved QA identities", () => {
  assert.equal(suiteEmail("checklist", "ab12"), "qa-sedra-suite-checklist-ab12@example.com")
  for (const other of ["qa-sedra-app-applicant-2@example.com", "qa-sedra-app-1@example.com", "qa-sedra-owner-1@example.com", "qa-sedra-reviewer@example.com", "someone@foulad.com"]) {
    assert.equal(QA_SUITE_EMAIL.test(other), false, other)
  }
  assert.throws(() => suiteEmail("bad name"))
  assert.throws(() => runRecord().identity("qa-sedra-app-applicant-2@example.com"))
})

test("clean-up lists only the businesses this run recorded; nothing recorded -> no clean-up call", () => {
  const r = runRecord()
  assert.equal(r.cleanupBody(), null)
  r.record({ tenant_id: "ten_1" }); r.record({ tenant_id: "ten_2" }); r.record({ tenant_id: "ten_1" })
  r.identity(suiteEmail("checklist", "x"))
  assert.deepEqual(r.cleanupBody(), { dry_run: false, tenant_ids: ["ten_1", "ten_2"], emails: ["qa-sedra-suite-checklist-x@example.com"] })
  assert.deepEqual(r.cleanupBody(true).dry_run, true)
  assert.throws(() => r.record({}))
})

test("the production suites use only suite identities as owners and clean up only what they recorded", () => {
  for (const f of ["onboarding-checklist-production.mjs", "onboarding-qa-production.mjs"]) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8")
    // No fixed or shared owner identities, and nothing from Sedra-App's range.
    assert.doesNotMatch(src, /["'`]qa-sedra-(owner|app|checklist|uninvited|ck-employee|employee|s1)-/, f)
    // Every /qa/cleanup call goes through the run record (no hand-written tenant list, no "all" clean-up).
    for (const m of src.matchAll(/["'`]\/qa\/cleanup["'`]\s*,\s*([^)]*)\)/g)) assert.match(m[1], /cleanupBody\(/, `${f}: ${m[0]}`)
  }
})
