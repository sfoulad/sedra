#!/usr/bin/env node
/**
 * Gateway baseline against a LOCAL stack: latency and tool counts of the Sedra MCP gateway as an assistant sees it.
 * Read-only plus dry_run. No model, no OAuth browser flow: it uses a seeded local API credential (the QA seed's
 * api_clients) the way mcp-e2e.test.mjs does. Refuses any target that is not loopback (assertLocalTargets, from the
 * acceptance harness lib/mcp-client.mjs: when that file is absent this exits 3, BLOCKED).
 *
 *   GATEWAY=http://localhost:8790 SECRETS=foulad/apps/backend/.seed-secrets.qa-run.json [CLIENT=operator] [N=5] \
 *     [TENANT=qa-shop] [OUT=baseline.json] node record-baseline.mjs
 *
 * The result records the stack's commit and dirty state and the machine load next to every number: a baseline taken on
 * a busy shared container is a rough reading, not a benchmark of the gateway.
 */
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { PERMANENT_QA_BUSINESSES } from "../qa-allowlist.mjs"
import { stats, toolSurface, envelopeConsistent, environment } from "./lib/baseline.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const clientFile = path.join(HERE, "../lib/mcp-client.mjs")
if (!fs.existsSync(clientFile)) { console.error("BLOCKED: foulad/tools/e2e/lib/mcp-client.mjs (the acceptance harness client) is not on this branch yet. Merge it first; this script reuses it and does not copy it."); process.exit(3) }
const { assertLocalTargets, gatewayClient } = await import(clientFile)

const GW = (process.env.GATEWAY || "http://localhost:8790").replace(/\/$/, "")
const TENANT = process.env.TENANT || "qa-shop"
const N = Math.max(1, Number(process.env.N || 5))
try { assertLocalTargets(GW) } catch (e) { console.error(e.message); process.exit(2) }
if (!PERMANENT_QA_BUSINESSES.includes(TENANT)) { console.error(`Refusing: ${TENANT} is not a permanent QA business`); process.exit(2) }
const S = JSON.parse(fs.readFileSync(process.env.SECRETS || "foulad/apps/backend/.seed-secrets.qa-run.json", "utf8"))
const clientName = process.env.CLIENT || "operator"
const token = S.api_clients?.[clientName]?.token
if (!token) { console.error(`no api_clients.${clientName} in the secrets file`); process.exit(2) }

const gw = gatewayClient(GW, process.env.MCP_PATH || "/")
const time = async (fn) => { const t0 = performance.now(); const v = await fn(); return [performance.now() - t0, v] }
const git = (...a) => { try { return execFileSync("git", a, { encoding: "utf8" }).trim() } catch { return "unavailable" } }

// Reads and one dry run. Names are the gateway's tool names; a tool the credential cannot see is recorded as absent.
const PLAN = [
  ["tenants_list", {}], ["select_business", { tenant: TENANT }], ["current_business", {}],
  ["reports_business_overview", {}], ["finance_sales_report", {}], ["finance_erp_report", { report: "profit_and_loss", period: "month" }],
  ["inventory_levels_list", {}], ["catalog_products_search", { limit: 5 }], ["customers_search", { limit: 5 }], ["approvals_list", { limit: 5 }],
  ["catalog_prices_bulk_update", { changes: [], dry_run: true, idempotency_key: "bench-baseline-dryrun-1" }],
]

const init = [], list = []
let surface = null, listed = []
for (let i = 0; i < N; i++) {
  const [tInit, s] = await time(() => gw.session(token))
  init.push(tInit)
  const [tList, tools] = await time(() => s.list())
  list.push(tList); listed = tools; surface = toolSurface(tools)
}
const names = new Set(listed.map((t) => t.name))
const perTool = {}
const sess = await gw.session(token)
for (const [tool, args] of PLAN) {
  if (!names.has(tool)) { perTool[tool] = { available: false }; continue }
  const lat = [], bytes = []
  let ok = 0, consistent = 0, statuses = {}
  for (let i = 0; i < N; i++) {
    const [ms, r] = await time(() => sess.call(tool, args))
    lat.push(ms); bytes.push(Buffer.byteLength(r.text ?? ""))
    const st = r.body?.status ?? (r.isError ? "error" : "unknown"); statuses[st] = (statuses[st] ?? 0) + 1
    if (r.body?.ok === true) ok++
    if (envelopeConsistent(r.res)) consistent++
  }
  perTool[tool] = { available: true, ok_rate: ok / N, envelope_consistent_rate: consistent / N, statuses, ...stats(lat), response_bytes_median: bytes.sort((a, b) => a - b)[Math.floor(bytes.length / 2)] }
}

const out = {
  schema: "sedra-mcp-baseline/1", provenance: "recorded-local", gateway: GW, tenant: TENANT, credential: clientName, runs_per_measure: N,
  stack: { repo_commit: git("rev-parse", "HEAD"), branch: git("rev-parse", "--abbrev-ref", "HEAD"), dirty: git("status", "--porcelain").length > 0 },
  environment: environment(),
  caveat: "Shared container; other sessions may have been running. Latency includes the gateway, Core and the local database. No model call was made.",
  initialize: stats(init), tools_list: stats(list), tool_surface: surface, tools: perTool,
}
if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify(out, null, 2) + "\n")
console.log(JSON.stringify({ ...out, tools: Object.fromEntries(Object.entries(perTool).map(([k, v]) => [k, v.available ? `p50 ${v.p50_ms?.toFixed?.(0)}ms p95 ${v.p95_ms?.toFixed?.(0)}ms ok ${v.ok_rate}` : "absent"])) }, null, 2))
