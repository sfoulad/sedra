#!/usr/bin/env node
/**
 * Computes the expected MCP tool set of a profile from the registry snapshot and explains a tools/list dump (or the
 * difference between two dumps, for example ChatGPT and Claude). Offline: reads files only.
 *
 *   node explain-tools.mjs --profile P3 --list                       # the expected tools and why the others are not offered
 *   node explain-tools.mjs --profile P3 --dump chatgpt-tools.json    # compare one dump with the registry
 *   node explain-tools.mjs --profile P3 --dump chatgpt.json --dump2 claude.json --labels ChatGPT,Claude [--server-list server.json]
 *   options: --flags feat1,feat2 (release flags ON in the deployment; default: code defaults)
 *            --deployed-version <registry_version the deployment reports> --snapshot <file> --json
 * A dump is a JSON array of tool names or tool objects, or { tools: [...] } / the raw tools/list result.
 */
import fs from "node:fs"
import { compareDumps, expectedTools, explainDump, loadProfiles, loadSnapshot } from "./lib/expected-tools.mjs"

const args = process.argv.slice(2)
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined }
const has = (k) => args.includes(`--${k}`)
const snapshot = loadSnapshot(opt("snapshot"))
const profiles = loadProfiles().profiles
const pid = opt("profile")
const profile = profiles[pid]
if (!profile) { console.error(`--profile must be one of ${Object.keys(profiles).join(", ")}`); process.exit(2) }
const flags = opt("flags") ? new Set(opt("flags").split(",").filter(Boolean)) : null
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"))
let out
if (has("list") || !opt("dump")) {
  const e = expectedTools(profile, snapshot, { flags })
  out = { profile: pid, registry_version: snapshot.registry_version, connection: e.connection, count: e.tools.length, tools: e.tools, not_offered: e.refused }
} else if (opt("dump2")) {
  const labels = (opt("labels") ?? "A,B").split(",")
  out = compareDumps(read(opt("dump")), read(opt("dump2")), profile, snapshot, { serverList: opt("server-list") ? read(opt("server-list")) : null, flags, labels })
} else {
  out = explainDump(read(opt("dump")), profile, snapshot, { flags, deployedRegistryVersion: opt("deployed-version") ?? null })
}
if (has("json")) console.log(JSON.stringify(out, null, 2))
else if (out.tools) console.log(`${pid} (${profile.title}): ${out.count} tools expected (registry ${out.registry_version}); connection role ${out.connection.role}, scopes ${out.connection.scopes.join(" ")}`)
else if (out.differences) { console.log(`counts ${JSON.stringify(out.counts)}; ${out.differences.length} difference(s)${out.explained ? "" : " (some NOT explained)"}`); for (const d of out.differences) console.log(`  ${d.tool} only in ${d.only_in}: ${d.explanation}`) }
else { console.log(`expected ${out.expected_count}, dump ${out.dump_count}; missing ${out.missing.length}, extra ${out.extra.length}${out.version_note ? `\n${out.version_note}` : ""}`); for (const d of [...out.missing, ...out.extra]) console.log(`  ${d.tool}: ${d.explanation}`) }
process.exit(out.ok === false ? 1 : 0)
