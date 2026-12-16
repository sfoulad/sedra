/**
 * Lighthouse 12.8.2 (mobile emulation, simulated throttling: the CLI defaults) on the eight page types in English and
 * Arabic (16 pages), three runs each, median score per category, against the local evidence store. Only accessibility,
 * best practices and SEO are scored here; performance is D14's. Writes lighthouse.json and lighthouse.md.
 *
 *   CHROME_PATH=/opt/pw-browsers/chromium-1243/chrome-linux64/chrome node test/evidence/run-lighthouse.mjs <out-dir> [runs] [filter]
 */
import { execFile } from "node:child_process"
import { promisify } from "node:util"
const run = promisify(execFile)
import { mkdirSync, writeFileSync, readFileSync } from "node:fs"
import { startLocalStore, PAGE_TYPES, withLang } from "./local-store.mjs"

const out = process.argv[2] ?? "evidence"
const runs = Number(process.argv[3] ?? 3)
const filter = process.argv[4]
mkdirSync(`${out}/lighthouse-reports`, { recursive: true })
const store = await startLocalStore(4312)
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
const CATS = ["accessibility", "best-practices", "seo"]
const rows = []
for (const lang of ["en", "ar"]) {
  for (const [name, path] of PAGE_TYPES) {
    if (filter && !`${name}-${lang}`.includes(filter)) continue
    const scores = { accessibility: [], "best-practices": [], seo: [] }
    const failing = new Set()
    for (let i = 1; i <= runs; i++) {
      const file = `${out}/lighthouse-reports/${name}-${lang}-${i}.json`
      // Asynchronous on purpose: the evidence store lives in this process and must keep answering while Lighthouse runs.
      await run("npx", ["--yes", "lighthouse@12.8.2", store.base + withLang(path, lang), "--quiet", "--output=json", `--output-path=${file}`, `--only-categories=${CATS.join(",")}`, "--chrome-flags=--headless=new --no-sandbox --disable-gpu"], { env: process.env, timeout: 240_000 })
      const j = JSON.parse(readFileSync(file, "utf8"))
      for (const c of CATS) scores[c].push(Math.round((j.categories[c].score ?? 0) * 100))
      for (const c of CATS) for (const ref of j.categories[c].auditRefs) { const a = j.audits[ref.id]; if (ref.weight > 0 && a.score !== null && a.score < 1) failing.add(`${c}:${ref.id}`) }
    }
    const row = { page: name, lang, runs: scores, median: Object.fromEntries(CATS.map((c) => [c, median(scores[c])])), notPerfect: [...failing] }
    rows.push(row)
    console.log(JSON.stringify({ page: name, lang, median: row.median, notPerfect: row.notPerfect }))
  }
}
await store.close()
writeFileSync(`${out}/lighthouse.json`, JSON.stringify({ tool: "Lighthouse 12.8.2, mobile defaults (simulated 4G, 4x CPU slowdown), local evidence store", runs, pages: rows }, null, 2))
const md = ["# Lighthouse (mobile), median of " + runs + " runs", "", "| Page | Lang | Accessibility | Best practices | SEO | Not 100 |", "| --- | --- | ---: | ---: | ---: | --- |", ...rows.map((r) => `| ${r.page} | ${r.lang} | ${r.median.accessibility} | ${r.median["best-practices"]} | ${r.median.seo} | ${r.notPerfect.join(", ") || "-"} |`), ""]
writeFileSync(`${out}/lighthouse.md`, md.join("\n"))
const low = rows.filter((r) => CATS.some((c) => r.median[c] < 95))
console.log(low.length ? `BELOW 95: ${low.map((r) => `${r.page}-${r.lang}`).join(", ")}` : "all categories >= 95 on every page")
process.exit(low.length ? 1 : 0)
