/**
 * axe-core (4.10, wcag2a, wcag2aa, wcag21a, wcag21aa, best-practice) and the browser console on the eight page types in
 * English and Arabic (16 pages), mobile emulation (iPhone 13), against the local evidence store. Writes axe.json.
 *
 *   CHROME_PATH=/opt/pw-browsers/chromium-1243/chrome-linux/chrome node test/evidence/run-axe.mjs <out-dir>
 */
import { writeFileSync, mkdirSync } from "node:fs"
import { chromium, devices } from "playwright"
import { AxeBuilder } from "@axe-core/playwright"
import { startLocalStore, PAGE_TYPES, EXTRA_PAGES, withLang } from "./local-store.mjs"

const out = process.argv[2] ?? "evidence"
mkdirSync(out, { recursive: true })
const store = await startLocalStore(4311)
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {})
const results = []
for (const lang of ["en", "ar"]) {
  for (const [name, path] of [...PAGE_TYPES, ...EXTRA_PAGES]) {
    const ctx = await browser.newContext({ ...devices["iPhone 13"] })
    const page = await ctx.newPage()
    const consoleErrors = []
    page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()) })
    page.on("pageerror", (e) => consoleErrors.push(String(e)))
    page.on("requestfailed", (r) => consoleErrors.push(`request failed: ${r.url()}`))
    const res = await page.goto(store.base + withLang(path, lang), { waitUntil: "networkidle" })
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"]).analyze()
    results.push({ page: name, lang, url: path, status: res.status(), violations: axe.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => n.target.join(" ")).slice(0, 5) })), passes: axe.passes.length, consoleErrors })
    await ctx.close()
  }
}
await browser.close(); await store.close()
writeFileSync(`${out}/axe.json`, JSON.stringify({ tool: "axe-core via @axe-core/playwright 4.10.2", device: "iPhone 13", pages: results }, null, 2))
const bad = results.filter((r) => r.violations.length || r.consoleErrors.length || r.status !== 200)
console.log(`pages: ${results.length}; violations: ${results.reduce((n, r) => n + r.violations.length, 0)}; console errors: ${results.reduce((n, r) => n + r.consoleErrors.length, 0)}`)
for (const r of bad) console.log(JSON.stringify({ page: r.page, lang: r.lang, status: r.status, violations: r.violations, consoleErrors: r.consoleErrors }))
process.exit(bad.length ? 1 : 0)
