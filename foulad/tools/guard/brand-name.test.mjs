/**
 * Brand guard (owner decision 2026-12-02): the Arabic name of the platform is «سيدرا», everywhere people or AI
 * assistants see it. The earlier spelling (sin, dal, ra, ta marbuta, with or without vowel marks, and the same word
 * ending in ha) must not appear in any tracked file under foulad/.
 *
 * Only docs/naming.md is exempt: it explains the sidr-tree origin of the name and quotes the tree's own word.
 *
 *   node --test tools/guard/brand-name.test.mjs
 *
 * The old spelling is built from code points here so this file does not contain it.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const SIN = "س", DAL = "د", RA = "ر", TA = "ة", HA = "ه"
const MARKS = /[ً-ْٰـ]/g // vowel marks, superscript alef and tatweel
const OLD = new RegExp(`${SIN}${DAL}${RA}[${TA}${HA}]`)
const EXEMPT = new Set(["docs/naming.md"])
const BINARY = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|gz|mp4|mov|lockb)$/i

const files = execFileSync("git", ["ls-files", "-z", "--", "."], { cwd: root, encoding: "utf8" })
  .split("\0").filter((f) => f && !EXEMPT.has(f) && !BINARY.test(f))

test("the old Arabic spelling of the brand appears in no tracked file (docs/naming.md excepted)", () => {
  assert.ok(files.length > 100, "the file list is not empty")
  const hits = []
  for (const f of files) {
    let text
    try { text = readFileSync(join(root, f), "utf8") } catch { continue }
    const lines = text.split("\n")
    lines.forEach((line, i) => { if (OLD.test(line.replace(MARKS, ""))) hits.push(`${relative(root, join(root, f))}:${i + 1}`) })
  }
  assert.deepEqual(hits, [], `Write the Arabic brand name as «${SIN}ي${DAL}${RA}ا» (see docs/naming.md). Found in:\n${hits.join("\n")}`)
})

test("the exemption stays narrow: the naming page is the only file that may quote the tree's word", () => {
  assert.deepEqual([...EXEMPT], ["docs/naming.md"])
  assert.match(readFileSync(join(root, "docs/naming.md"), "utf8"), /سيدرا/)
})
