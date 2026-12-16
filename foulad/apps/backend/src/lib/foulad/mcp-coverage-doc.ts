import fs from "fs"
import path from "path"
import "./capabilities"
import { listCapabilities, type Capability } from "./registry"
import { CAPABILITY_EXEMPT, COVERAGE_NOTES, ROUTE_COVERAGE } from "./mcp-coverage"
import { PERMISSIONS } from "./permissions"

/** An e2e acceptance suite: its short name and source text (used for the "Tests" column). */
export type E2eSuite = readonly [name: string, source: string]

/**
 * The test sources scanned for the "Tests" column, in a stable order: e2e acceptance suites (name) and HTTP integration specs
 * ("http:name"). Unit specs are not scanned: they change often and would force a regeneration on every edit. A spec counts for a capability when it names it as a string.
 * `foulad` is the foulad/ directory.
 */
export function loadCoverageSuites(foulad: string): E2eSuite[] {
  const read = (dir: string, match: RegExp, label: (f: string) => string): E2eSuite[] =>
    (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((f) => match.test(f)).sort().map((f): E2eSuite => [label(f), fs.readFileSync(path.join(dir, f), "utf8")])
  const backend = path.join(foulad, "apps/backend")
  return [
    ...read(path.join(foulad, "tools/e2e"), /\.mjs$/, (f) => f.replace(/-acceptance\.mjs$|\.mjs$/, "")),
    ...read(path.join(backend, "integration-tests/http"), /\.spec\.ts$/, (f) => `http:${f.replace(/\.spec\.ts$/, "")}`),
  ]
}

/**
 * Renders foulad/docs/mcp-coverage.md from the live capability registry. Pure and deterministic (no database, no
 * network, no clock): the committed file must equal this output, enforced by __tests__/mcp-coverage-doc.unit.spec.ts.
 * Hand-written notes live in the registry (`mcpExempt`, `feature`) and in lib/foulad/mcp-coverage.ts, never in the doc.
 */
/**
 * AI assistants and integrations hold no people permissions (permissions.ts hasPermission): a capability that needs a business
 * permission is refused to them with 403 missing_permission unless it is a proposal (humanApproval) or grants machineAccess.
 * The catalogue still lists it, so the matrix says so instead of "yes".
 */
const aiRefused = (c: Capability<any>) => !c.humanOnly && !!c.permission && !c.humanApproval && !c.machineAccess

export function renderMcpCoverage(suites: readonly E2eSuite[]): string {
  const routesFor = (cap: string) => Object.entries(ROUTE_COVERAGE).filter(([, v]) => "capability" in v && v.capability === cap).map(([k]) => k)
  const caps = listCapabilities().filter((c) => !c.platformOnly).sort((a, b) => a.name.localeCompare(b.name))
  const rows = caps.map((c) => {
    const exempt = CAPABILITY_EXEMPT[c.name] ?? c.mcpExempt ?? COVERAGE_NOTES[c.name]
    const mcp = c.humanOnly ? "no (exempt)" : aiRefused(c) ? "no (people only)" : c.humanApproval ? "proposal" : c.action === "sensitive" ? "approval" : "yes"
    const role = `${c.minRole}${c.permission ? ` + ${c.permission} (default ${PERMISSIONS[c.permission].default_min_role})` : ""}`
    const approval = c.humanApproval ? "AI: approval, runs as the approving person" : c.action === "sensitive" ? "AI: approval" : c.apiClientApproval ? `AI: approval for ${c.apiClientApproval.reason}; dry_run + idempotency` : c.action === "read" ? "-" : "dry_run + idempotency"
    const tests = suites.filter(([, src]) => src.includes(`"${c.name}"`) || src.includes(`'${c.name}'`) || src.includes(`/${c.name}`)).map(([n]) => n)
    const r = routesFor(c.name)
    return `| ${c.name.split(".")[0]} | \`${c.name}\` | yes${r.length ? ` (${r.map((x) => `\`${x}\``).join(", ")})` : " (invoke)"} | yes | ${mcp} | ${role} | ${approval} | ${exempt ?? (c.humanOnly ? "people only" : aiRefused(c) ? "Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app." : "-")} | ${tests.join(", ") || "-"} |`
  })
  const exemptRoutes = Object.entries(ROUTE_COVERAGE).filter(([, v]) => "exempt" in v).map(([k, v]) => `| \`${k}\` | ${(v as any).exempt} |`)
  return `# Merchant capability coverage (generated)

Generated from the capability registry by \`npx medusa exec ./src/scripts/mcp-matrix.ts\`. Do not edit by hand.
\`src/lib/foulad/__tests__/mcp-coverage.unit.spec.ts\` fails the build when a merchant route or people-only capability has no MCP coverage or documented exemption.

- **Sedra app**: every capability is reachable through \`POST /sedra/app/invoke/{capability}\`; dedicated routes are listed.
- **API**: Agent API \`POST /sedra/agent/invoke/{capability}\` (same pipeline).
- **MCP**: \`yes\` = tool available to AI assistants; \`approval\` = the call creates an approval request; \`proposal\` = money action, approved and executed as the approving person; \`no (exempt)\` = people only (reason given); \`no (people only)\` = listed, but assistants hold no people permissions so their calls are refused.
- Platform administration capabilities are never offered to merchant AI and are not listed.

Totals: ${rows.length} merchant capabilities; ${caps.filter((c) => !c.humanOnly && !aiRefused(c)).length} available to AI (${caps.filter((c) => c.humanApproval || c.action === "sensitive").length} only as approvals or proposals); ${caps.filter((c) => c.humanOnly || aiRefused(c)).length} people only.

| Domain | Capability | Sedra app | API | MCP | Role / permission | Approval | Limitation / exemption | Tests |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
${rows.join("\n")}

## App routes without MCP equivalent (documented exemptions)

| Route | Reason |
| --- | --- |
${exemptRoutes.join("\n")}
`
}
