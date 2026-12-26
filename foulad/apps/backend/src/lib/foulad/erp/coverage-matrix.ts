/**
 * The ERP coverage matrix (docs/erp-coverage-matrix.json, rendered to docs/erp-coverage-matrix.md) and the committed ERP snapshot
 * (docs/erp-coverage-snapshot.json). Pure rendering and consistency helpers; the drift test is __tests__/erp-coverage-drift.unit.spec.ts.
 * Not wired into any runtime path.
 */
export const COVERAGE_STATES = ["exposed", "human-only", "internal-only", "not_integrated", "unverified"] as const
export type CoverageState = (typeof COVERAGE_STATES)[number]
export type CoverageCell = { state: CoverageState; via?: string; reason?: string }
export type MatrixRow = {
  id: string; kind: "report" | "workflow" | "setting" | "method"; name: string; erp: "implemented" | "not_in_snapshot"
  core: CoverageCell; apple: CoverageCell; mcp: CoverageCell; approval: string; deployment: string; e2e: string; activation: string
}
export type Matrix = { description: string; snapshot: string; apple_source: string; rows: MatrixRow[] }
export type Snapshot = { source: string; ref: string; commit: string; reports: { id: string; module: string; from_required: boolean; filters: string[] }[]; event_types: string[]; http_methods: string[] }

/** Markdown table cell: backslashes first (so the escapes added next are not themselves escaped away), then pipes, then line breaks. */
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
const cell = (c: CoverageCell) => esc([c.state, c.via, c.reason].filter(Boolean).join(": "))

export function renderMatrix(m: Matrix, snap: Snapshot): string {
  const reports = new Map(snap.reports.map((r) => [r.id, r]))
  const head = "| Capability | ERP implementation | Core integration | Apple integration | MCP exposure | Human approval | Deployment status | End-to-end verification | Activation status |\n|---|---|---|---|---|---|---|---|---|\n"
  const line = (r: MatrixRow) => {
    const rep = reports.get(r.name)
    const erp = r.kind === "report" && rep ? `${r.erp} (${rep.module}${rep.from_required ? "; from required" : ""}${rep.filters.length ? `; filters ${rep.filters.join(", ")}` : ""})` : r.erp
    return `| ${esc(r.name)} | ${esc(erp)} | ${cell(r.core)} | ${cell(r.apple)} | ${cell(r.mcp)} | ${esc(r.approval)} | ${esc(r.deployment)} | ${esc(r.e2e)} | ${esc(r.activation)} |`
  }
  const section = (title: string, kind: MatrixRow["kind"]) => `## ${title}\n\n${head}${m.rows.filter((r) => r.kind === kind).map(line).join("\n")}\n`
  const count = (k: MatrixRow["kind"]) => m.rows.filter((r) => r.kind === k).length
  return `# ERP coverage matrix

Generated from \`docs/erp-coverage-matrix.json\` and \`docs/erp-coverage-snapshot.json\` by \`__tests__/erp-coverage-drift.unit.spec.ts\`; never edit by hand.
Regenerate: \`UPDATE_ERP_COVERAGE=1 TEST_TYPE=unit NODE_OPTIONS=--experimental-vm-modules npx jest src/lib/foulad/__tests__/erp-coverage-drift.unit.spec.ts\` (in foulad/apps/backend) after editing the JSON.

ERP side: ${snap.source} at commit ${snap.commit} (${snap.ref}): ${snap.reports.length} reports, ${snap.event_types.length} event types, HTTP methods ${snap.http_methods.join(", ")}. The ERP side is a committed snapshot, never a live fetch.
Apple side: ${m.apple_source}.

## How the ERP snapshot is updated

ERP does not edit this repository. When the ERP registers, renames or removes a report, an event type or an HTTP method, ERP asks Core on contracts issue 39 (sfoulad/sedra-internal-contracts) to refresh the snapshot. Core then runs, with the ERP checkout at the commit named in that request:

\`python3 -I foulad/tools/erp/erp-coverage-snapshot.py <sedra-erp checkout> --ref <commit> > foulad/docs/erp-coverage-snapshot.json\`

The script parses the ERP sources with the ast module (nothing is executed or fetched) and records the commit. The drift test then fails until every new or changed ERP capability has an assessed row in the matrix and the code allowlists agree with it. Core never changes the snapshot by hand.

## States

- exposed: Core has an integration (a capability or an emitter), the app has a screen, or MCP has a tool (the via names it).
- human-only: done only by a person in the Sedra app, never offered to an assistant.
- internal-only: used inside Core or the ERP, not offered to merchants or assistants (the reason says why).
- not_integrated: nothing exists on that side (the reason says why).
- unverified: a fact this repository cannot confirm (the reason says what is missing). Never read it as yes.

Counts: ${count("report")} reports, ${count("workflow")} event workflows, ${count("setting")} settings events, ${count("method")} ERP HTTP methods.

${section("Reports", "report")}
${section("Event workflows", "workflow")}
${section("Settings events", "setting")}
${section("ERP HTTP methods", "method")}`
}

export type CodeAllowlists = { financeReports: readonly string[]; erpReports: readonly string[]; mcpReports: readonly string[]; eventTypes: readonly string[] }

/**
 * The drift rules as data: returns one message per violation (empty means no drift).
 * (a) every snapshot report has a row classified for Core, Apple and MCP; (b) the matrix and the code allowlists agree;
 * (c) every snapshot report, event type and HTTP method, and every event type Core sends, has an assessment row.
 */
export function findDrift(m: Matrix, snap: Snapshot, code: CodeAllowlists): string[] {
  const out: string[] = []
  const byId = new Map(m.rows.map((r) => [r.id, r]))
  const reports = m.rows.filter((r) => r.kind === "report")
  const events = m.rows.filter((r) => r.kind === "workflow" || r.kind === "setting")
  for (const rep of snap.reports) {
    const row = byId.get(`report.${rep.id}`)
    if (!row) { out.push(`report ${rep.id}: no matrix row`); continue }
    for (const side of ["core", "apple", "mcp"] as const) if (!COVERAGE_STATES.includes(row[side].state) || row[side].state === "unverified") out.push(`report ${rep.id}: ${side} is not classified`)
  }
  const exposed = (rows: MatrixRow[], side: "core" | "mcp") => rows.filter((r) => r[side].state === "exposed").map((r) => r.name)
  const diff = (a: readonly string[], b: readonly string[]) => [...new Set(a)].filter((x) => !b.includes(x))
  for (const x of diff(exposed(reports, "core"), code.financeReports)) out.push(`report ${x}: matrix says Core exposes it, FINANCE_REPORTS does not`)
  for (const x of diff(code.financeReports, exposed(reports, "core"))) out.push(`report ${x}: FINANCE_REPORTS offers it, the matrix does not say exposed`)
  for (const x of diff(exposed(reports, "mcp"), code.mcpReports)) out.push(`report ${x}: matrix says MCP exposes it, the tool enum does not`)
  for (const x of diff(code.mcpReports, exposed(reports, "mcp"))) out.push(`report ${x}: the tool enum offers it, the matrix does not say exposed`)
  for (const x of diff(code.erpReports, snap.reports.map((r) => r.id))) out.push(`report ${x}: Core asks the ERP for it, the snapshot does not register it`)
  for (const x of diff(exposed(events, "core"), code.eventTypes)) out.push(`event ${x}: matrix says Core sends it, the emitters do not know it`)
  for (const x of diff(code.eventTypes, exposed(events, "core"))) out.push(`event ${x}: the emitters know it, the matrix does not say exposed`)
  for (const t of [...snap.event_types, ...code.eventTypes]) if (!byId.has(`event.${t}`)) out.push(`event ${t}: no matrix row`)
  for (const mm of snap.http_methods) if (!byId.has(`method.${mm}`)) out.push(`method ${mm}: no matrix row`)
  return [...new Set(out)]
}
