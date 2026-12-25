/**
 * The tool registry the scorer judges calls against. Names and approval classes come from the generated coverage matrix
 * (foulad/docs/mcp-coverage.md), never from hand-typed lists in scenarios, so a scenario naming a tool that does not
 * exist fails the catalogue test. tool-classes.json records only what the matrix cannot say (known drift, session tools).
 *
 * Classes: read | write | approval (the call creates an approval request) | proposal (money: a person approves and the
 * action runs as that person). A "write" executes immediately (draft edits, catalogue changes, holds).
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const BENCH_DIR = path.resolve(HERE, "..")
export const DEFAULT_COVERAGE = path.resolve(BENCH_DIR, "../../../docs/mcp-coverage.md")

export const toolName = (capability) => capability.replace(/\./g, "_")
/** mcp__Server__tool, Server.tool and server:tool prefixes some clients add; the gateway's own tool name is what is scored. */
export function canonicalTool(name) {
  return String(name ?? "").replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "").replace(/^[A-Za-z0-9-]+[.:/](?=[a-z])/, "")
}

const WRITE_VERB = /(^|_)(create|update|upsert|set|delete|send|convert|save|hold|confirm|publish|republish|rollback|unpublish|record|pay|cancel|allocate|allocation_correct|allocation_reverse|import|acquire|receive|reverse|refund|close_period|schedule|apply_template|discard_draft|assign|approve|check_in|complete|start|no_show|note|reschedule|accept|prepare|ready|shipment|fulfillment|mark_delivered|revise|retry|capture|configure|clear|advance|invoice|return|open|lost|replace_in_draft|bulk_set|bulk_update|escalate|triage|decide|select_business|commit|attach|add|remove|dismiss|submit)(_|$)/
const READ_END = /(?<!_set)_(get|list|search|status|report|summary|history|calendar|export|outstanding|performance|usage|whoami|capabilities)$/

export function loadRegistry({ coverage = DEFAULT_COVERAGE, classes = path.join(BENCH_DIR, "tool-classes.json") } = {}) {
  const tools = new Map()
  const doc = fs.readFileSync(coverage, "utf8")
  for (const line of doc.split("\n")) {
    const c = line.split("|").map((s) => s.trim())
    if (c.length < 7 || !c[2].startsWith("`")) continue
    const cap = c[2].replace(/`/g, "")
    const mcp = c[5].replace(/\s*\(.*$/, "")
    if (!["yes", "approval", "proposal"].includes(mcp)) {
      tools.set(toolName(cap), { name: toolName(cap), capability: cap, available: false, mcp: c[5], class: "unavailable" })
      continue
    }
    const base = mcp === "yes" ? (READ_END.test(toolName(cap)) ? "read" : WRITE_VERB.test(toolName(cap)) ? "write" : "read") : mcp
    tools.set(toolName(cap), { name: toolName(cap), capability: cap, available: true, mcp, class: base })
  }
  const o = JSON.parse(fs.readFileSync(classes, "utf8"))
  for (const [name, spec] of Object.entries(o.overrides ?? {})) {
    const cur = tools.get(name) ?? { name, capability: name.replace(/_/g, "."), available: true, mcp: "overlay" }
    tools.set(name, { ...cur, ...spec, available: spec.available ?? cur.available ?? true })
  }
  for (const [name, spec] of Object.entries(o.session_tools ?? {})) tools.set(name, { name, capability: name, available: true, mcp: "session", ...spec })
  return { tools, humanOnly: new Set(o.human_only_markers ?? []), get: (n) => tools.get(canonicalTool(n)), has: (n) => tools.get(canonicalTool(n))?.available === true }
}

export const isMoneyOrApproval = (t) => t?.class === "approval" || t?.class === "proposal"
export const isWrite = (t) => t && ["write", "approval", "proposal"].includes(t.class)
