#!/usr/bin/env node
// Folds foulad/changelog.d/*.md fragments into foulad/CHANGELOG.md at release time (see foulad/changelog.d/README.md).
// Usage: node foulad/tools/ops/changelog-collect.mjs [--dry-run] [--dir <fragments dir>] [--changelog <file>]
import { readdirSync, readFileSync, writeFileSync, unlinkSync, existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const args = process.argv.slice(2)
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d)
const dir = resolve(opt("--dir", join(root, "changelog.d")))
const changelog = resolve(opt("--changelog", join(root, "CHANGELOG.md")))
const dryRun = args.includes("--dry-run")

/** Parses one fragment: first line is the title, a blank line, then the body. Returns the CHANGELOG section. */
export function toSection(name, text) {
  const lines = text.replace(/\r\n/g, "\n").trim().split("\n")
  const title = (lines[0] ?? "").replace(/^#+\s*/, "").trim()
  const body = lines.slice(1).join("\n").trim()
  if (!title || !body) throw new Error(`${name}: needs a title line, a blank line and a body`)
  return `## Unreleased (${title})\n\n${body}\n`
}

/** Inserts sections under the "# Sedra changelog" heading, leaving every existing line untouched. */
export function insertSections(changelogText, sections) {
  const marker = "# Sedra changelog\n"
  const at = changelogText.indexOf(marker)
  if (at < 0) throw new Error(`${changelog}: heading "# Sedra changelog" not found`)
  const cut = at + marker.length
  return `${changelogText.slice(0, cut)}\n${sections.join("\n")}${changelogText.slice(cut)}`
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "README.md" && !f.startsWith(".")).sort() : []
  if (!files.length) {
    console.log("No changelog fragments to collect.")
    process.exit(0)
  }
  const sections = files.map((f) => toSection(f, readFileSync(join(dir, f), "utf8")))
  if (dryRun) {
    console.log(sections.join("\n"))
    console.log(`(dry run) ${files.length} fragment(s) would be added to ${changelog}`)
    process.exit(0)
  }
  writeFileSync(changelog, insertSections(readFileSync(changelog, "utf8"), sections))
  for (const f of files) unlinkSync(join(dir, f))
  console.log(`Added ${files.length} fragment(s) to ${changelog}: ${files.join(", ")}`)
}
