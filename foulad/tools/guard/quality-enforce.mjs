/**
 * Quality-gate evidence check for a pull request (offline, no dependencies).
 *
 * The advisory classifier (sedra-quality-gates gate.py) says WHICH level a change has. This script decides whether the
 * PR carries the evidence that level needs, from facts visible on the PR itself. It is deliberately small; the policy
 * stays in sfoulad/sedra-agent-skills and is read at run time (the level and tags arrive as input).
 *
 *   node tools/guard/quality-enforce.mjs input.json
 *   node tools/guard/quality-enforce.mjs --checkout DIR --base SHA --head SHA [--classify classify.json] [--pr pr.json] [--comments comments.json]
 *   prints a Markdown summary, exits 0 (pass or neutral) or 1 (fail)
 *
 * Rules (R3 only; R0/R1 are neutral, R2 is reported but never fails):
 *  - level unknown (policy token unavailable, e.g. a fork or Dependabot run): FAIL CLOSED unless every changed file is
 *    provably R0/R1 by the short local list below; then neutral.
 *  - R3 needs an "Independent-Review:" line on a PR comment for the exact head commit, by a reviewer session different
 *    from the "Author-Session:" declared in the PR description, with verdict approve or approve_with_fixes.
 *  - R3 with an auth, authorization, tenant-isolation, payments or mcp-oauth tag also needs negative tests: the review
 *    line names `negative-tests=<path>`, that path is a test file changed by the PR, and its added lines contain a
 *    negative assertion (reject, 401/403/404/409/422, forbidden, cross-tenant, idempotent replay, unbalanced, ...).
 *
 *  - R3 that changes a manifest or lockfile also needs `Dependency-Evidence: head=<40 hex> result=verified` (PR text).
 *
 * The review line is `Independent-Review: head=<40 hex> reviewer=<session> verdict=<approve|approve_with_fixes>
 * [negative-tests=<path>]`. It is text on the PR, so it proves presence, head binding and a different declared session,
 * not identity (all agent sessions share one GitHub account). The authoritative record stays the evidence registry.
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const NEGATIVE_TAGS = ["auth", "authorization", "tenant-isolation", "payments", "mcp-oauth"]
// Local, deliberately short: only what is certainly R0/R1 when the policy cannot be loaded.
const SAFE_WITHOUT_POLICY = [/\.md$/i, /^foulad\/docs\//, /^foulad\/brand\//, /^foulad\/apps\/site\//, /\.css$/i]
const TEST_FILE = /(^|\/)(__tests__|integration-tests)\/|\.(spec|test)\.(ts|tsx|mjs|js)$|acceptance\.mjs$/
const NEGATIVE = /\b(40[1349]|422|reject(s|ed)?|forbidden|unauthori[sz]ed|denied|toThrow|cross-tenant|other tenant|not allowed|idempoten\w*|replay|duplicate|unbalanced|refused|fails? closed)\b/i
const MANIFEST = /(^|\/)(package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.toml|Cargo\.lock|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|Gemfile\.lock|go\.mod|go\.sum)$/
const DEP_LINE = /^\s*Dependency-Evidence:\s*(.+)$/im
const LINE = /^\s*Independent-Review:\s*(.+)$/im

const kv = (s) => Object.fromEntries([...s.matchAll(/([a-z-]+)=("[^"]*"|\S+)/gi)].map((m) => [m[1].toLowerCase(), m[2].replace(/^"|"$/g, "")]))

/**
 * input: { level: "R0".."R3"|null, tags: string[], files: string[], head: string, prBody: string,
 *          comments: string[] (PR comment and review bodies), addedLines: { [path]: string } (added lines of changed files) }
 * returns { ok, neutral, level, problems: string[], notes: string[] }
 */
export function decide(input) {
  const { level, tags = [], files = [], head = "", prBody = "", comments = [], addedLines = {} } = input
  const problems = [], notes = []
  if (!level) {
    const unsafe = files.filter((f) => !SAFE_WITHOUT_POLICY.some((re) => re.test(f)))
    if (unsafe.length === 0) return { ok: true, neutral: true, level: "R0/R1 (local)", problems, notes: ["policy unavailable; every changed file is documentation, brand or UI"] }
    problems.push(`risk level unknown (policy token unavailable) and ${unsafe.length} changed file(s) are not provably R0/R1: failing closed`)
    return { ok: false, neutral: false, level: "unknown", problems, notes }
  }
  if (level === "R0" || level === "R1") return { ok: true, neutral: true, level, problems, notes }
  if (level !== "R3") return { ok: true, neutral: true, level, problems, notes: ["R2: independent review is required by the skill but not enforced by this check"] }

  const author = (prBody.match(/^\s*Author-Session:\s*(\S+)/im) || [])[1]
  if (!author) problems.push("PR description has no 'Author-Session: <session>' line")
  const reviews = comments.map((c) => (c.match(LINE) || [])[1]).filter(Boolean).map(kv)
    .filter((r) => r.head && head && r.head.toLowerCase() === head.toLowerCase())
  if (reviews.length === 0) problems.push(`no 'Independent-Review: head=${head.slice(0, 12)}...' line for the exact head commit (a review of an older head does not count)`)
  const good = reviews.filter((r) => r.reviewer && author && r.reviewer.toLowerCase() !== author.toLowerCase() && /^(approve|approve_with_fixes)$/.test(r.verdict || ""))
  if (reviews.length && good.length === 0) problems.push("the review at this head is by the author's own session or its verdict is not approve/approve_with_fixes")

  if (tags.some((t) => NEGATIVE_TAGS.includes(t))) {
    const named = good.map((r) => r["negative-tests"]).filter(Boolean)
    const ok = named.some((p) => files.includes(p) && TEST_FILE.test(p) && NEGATIVE.test(addedLines[p] || ""))
    if (!ok) problems.push(`tags [${tags.filter((t) => NEGATIVE_TAGS.includes(t)).join(", ")}] need negative tests: the review line must carry negative-tests=<test file changed by this PR> whose added lines assert a rejection, denial, cross-tenant, replay or imbalance`)
  }
  // R3 that adds or changes a dependency: registry verification recorded for the exact head (skill sedra-quality-gates).
  if (files.some((f) => MANIFEST.test(f))) {
    const dep = [prBody, ...comments].map((c) => (c.match(DEP_LINE) || [])[1]).filter(Boolean).map(kv)
      .some((d) => d.head && head && d.head.toLowerCase() === head.toLowerCase() && d.result === "verified")
    if (!dep) problems.push(`a manifest or lockfile changed: needs 'Dependency-Evidence: head=${head.slice(0, 12)}... result=verified' (existence, publisher, age, install scripts, advisories, typosquat check against the registry)`)
  }
  return { ok: problems.length === 0, neutral: false, level, problems, notes }
}

export function summary(r) {
  const lines = [`### Evidence check: ${r.ok ? (r.neutral ? "neutral" : "pass") : "FAIL"} (level ${r.level})`]
  for (const p of r.problems) lines.push(`- ${p}`)
  for (const n of r.notes) lines.push(`- ${n}`)
  return lines.join("\n")
}

/** Build the input from a checkout and the files the workflow saved (classify.json may be absent: level unknown). */
export function collect({ checkout, base, head, classify, pr, comments }) {
  const git = (...a) => execFileSync("git", ["-C", checkout, ...a], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  const files = git("diff", "--name-only", `${base}...${head}`).split("\n").filter(Boolean)
  const addedLines = {}
  for (const f of files.filter((x) => TEST_FILE.test(x))) {
    addedLines[f] = git("diff", "-U0", `${base}...${head}`, "--", f).split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n")
  }
  const c = classify && existsSync(classify) ? JSON.parse(readFileSync(classify, "utf8")) : {}
  return { level: c.level || null, tags: c.tags || [], files, head, addedLines,
    prBody: pr && existsSync(pr) ? (JSON.parse(readFileSync(pr, "utf8")).body || "") : "",
    comments: comments && existsSync(comments) ? JSON.parse(readFileSync(comments, "utf8")) : [] }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const a = process.argv.slice(2)
  const opt = (n) => { const i = a.indexOf(`--${n}`); return i >= 0 ? a[i + 1] : undefined }
  const input = opt("checkout") ? collect({ checkout: opt("checkout"), base: opt("base"), head: opt("head"), classify: opt("classify"), pr: opt("pr"), comments: opt("comments") })
    : JSON.parse(readFileSync(a[0], "utf8"))
  const r = decide(input)
  console.log(summary(r))
  process.exit(r.ok ? 0 : 1)
}
