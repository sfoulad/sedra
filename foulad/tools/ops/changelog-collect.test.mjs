// Offline test of foulad/tools/ops/changelog-collect.mjs: node --test foulad/tools/ops/changelog-collect.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { execFileSync } from "node:child_process"
import { insertSections, toSection } from "./changelog-collect.mjs"

const script = join(dirname(fileURLToPath(import.meta.url)), "changelog-collect.mjs")

test("a fragment becomes an Unreleased section", () => {
  assert.equal(toSection("a.md", "storefront: x\n\n- one\n"), "## Unreleased (storefront: x)\n\n- one\n")
})

test("a fragment without a title or body is refused", () => {
  assert.throws(() => toSection("bad.md", "only a title"), /needs a title line/)
})

test("sections go under the heading and existing entries are untouched", () => {
  const old = "# Sedra changelog\n\n## Unreleased (old)\n\n- keep\n"
  const next = insertSections(old, ["## Unreleased (new)\n\n- add\n"])
  assert.ok(next.startsWith("# Sedra changelog\n\n## Unreleased (new)"))
  assert.ok(next.endsWith("## Unreleased (old)\n\n- keep\n"))
})

test("the CLI folds fragments in file name order, deletes them and keeps the README", () => {
  const dir = mkdtempSync(join(tmpdir(), "changelog-"))
  writeFileSync(join(dir, "b.md"), "B title\n\n- b\n")
  writeFileSync(join(dir, "a.md"), "A title\n\n- a\n")
  writeFileSync(join(dir, "README.md"), "# not a fragment\n")
  const log = join(mkdtempSync(join(tmpdir(), "changelog-out-")), "CHANGELOG.md")
  writeFileSync(log, "# Sedra changelog\n\n## Old\n\n- x\n")
  execFileSync("node", [script, "--dir", dir, "--changelog", log])
  const out = readFileSync(log, "utf8")
  assert.ok(out.indexOf("(A title)") < out.indexOf("(B title)") && out.indexOf("(B title)") < out.indexOf("## Old"))
  assert.deepEqual(readdirSync(dir).sort(), ["README.md"])
})
