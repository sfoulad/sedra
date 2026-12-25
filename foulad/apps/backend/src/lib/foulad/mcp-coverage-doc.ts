import fs from "fs"
import path from "path"
import "./capabilities"
import { describeCapability, listCapabilities, type Capability } from "./registry"
import { CAPABILITY_EXEMPT, COVERAGE_NOTES, ROUTE_COVERAGE } from "./mcp-coverage"
import { PERMISSIONS } from "./permissions"
import { machineRefused } from "./merchant-only"
import { ACCESS, type Access } from "./ai-connections"
import { presetScopes } from "./ai-authorization"
import { CLASS_LABEL, GATEWAY_META_TOOLS, connectionActor, reconcile, toolNameOf, type UnavailableClass } from "./mcp-reconcile"

/** The actor of an OAuth connection at an access level (the consent page's Read only and Assistant). */
export const accessActor = (a: Access) => connectionActor(presetScopes(a), ACCESS[a].role)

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
 * It is not offered to them (usableBy), and the matrix says so instead of "yes".
 */
const aiRefused = (c: Capability<any>) => !c.humanOnly && machineRefused(c)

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
    return `| ${c.name.split(".")[0]} | \`${c.name}\` | yes${r.length ? ` (${r.map((x) => `\`${x}\``).join(", ")})` : " (invoke)"} | yes | ${mcp} | ${role} | ${approval} | ${exempt ?? (c.humanOnly ? "people only" : aiRefused(c) ? "Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app." : "-")} | ${tests.join(", ") || "-"} |`
  })
  const rec = (a: Access) => reconcile(accessActor(a))
  const asst = rec("assistant"), ro = rec("read_only")
  const byClass = new Map<UnavailableClass, number>()
  for (const u of asst.unavailable) byClass.set(u.verdict!.class, (byClass.get(u.verdict!.class) ?? 0) + 1)
  const exemptRoutes = Object.entries(ROUTE_COVERAGE).filter(([, v]) => "exempt" in v).map(([k, v]) => `| \`${k}\` | ${(v as any).exempt} |`)
  return `# Merchant capability coverage (generated)

Generated from the capability registry by \`npx medusa exec ./src/scripts/mcp-matrix.ts\`. Do not edit by hand.
\`src/lib/foulad/__tests__/mcp-coverage.unit.spec.ts\` fails the build when a merchant route or people-only capability has no MCP coverage or documented exemption.

- **Sedra app**: every capability is reachable through \`POST /sedra/app/invoke/{capability}\`; dedicated routes are listed.
- **API**: Agent API \`POST /sedra/agent/invoke/{capability}\` (same pipeline).
- **MCP**: \`yes\` = tool available to AI assistants; \`approval\` = the call creates an approval request; \`proposal\` = money action, approved and executed as the approving person; \`no (exempt)\` = people only (reason given); \`no (people only)\` = needs a people permission that assistants never hold, so it is not offered to them (a call is refused with 403 missing_permission).
- Platform administration capabilities are never offered to merchant AI and are not listed.

Totals: ${rows.length} merchant capabilities; ${caps.filter((c) => !c.humanOnly && !aiRefused(c)).length} available to AI (${caps.filter((c) => c.humanApproval || c.action === "sensitive").length} only as approvals or proposals); ${caps.filter((c) => c.humanOnly || aiRefused(c)).length} people only.

## Reconciliation: what an AI connection can use

Computed from the same code the Core capability catalog and the MCP gateway use (\`lib/foulad/mcp-reconcile.ts\`; \`__tests__/mcp-capability-reconciliation.unit.spec.ts\` asserts the invariants). An OAuth connection is capped at manager role for Assistant access (\`ai-connections.ts\` ACCESS) and viewer for Read only; it never holds platform administration.

| Step | Assistant (manager) | Read only (viewer) | Rule |
| --- | --- | --- | --- |
| Registered capabilities | ${asst.registry.length} | ${ro.registry.length} | \`defineCapability\` |
| Release flag on | ${asst.enabled.length} | ${ro.enabled.length} | \`registry.ts\` isCapabilityEnabled |
| Offered (not platform-only) | ${asst.offered.length} | ${ro.offered.length} | \`merchant-only.ts\` offeredTo |
| Usable by the connection | ${asst.usable.length} | ${ro.usable.length} | \`merchant-only.ts\` usableBy |
| of which approval or proposal only | ${asst.approvalGated.length} | ${ro.approvalGated.length} | \`registry.ts\` requires_approval |
| Not usable | ${asst.unavailable.length} | ${ro.unavailable.length} | classified in the table below |
| Gateway session tools (not capabilities) | ${GATEWAY_META_TOOLS.length} | ${GATEWAY_META_TOOLS.length} | \`mcp-gateway/src/index.ts\` GATEWAY_TOOLS |
| Exposed MCP tools | ${asst.tools.length} | ${ro.tools.length} | usable capabilities + session tools |

Not usable by an Assistant connection, by class: ${(Object.keys(CLASS_LABEL) as UnavailableClass[]).map((k) => `${CLASS_LABEL[k]} ${byClass.get(k) ?? 0}`).join("; ")}. Business module, plan and entitlement checks run per business at call time, so a listed tool can still be refused for a business that lacks the module or plan (\`pipeline.ts\`).

| Domain | Capability | Sedra app | API | MCP | Role / permission | Approval | Limitation / exemption | Tests |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
${rows.join("\n")}

## App routes without MCP equivalent (documented exemptions)

| Route | Reason |
| --- | --- |
${exemptRoutes.join("\n")}
`
}

/**
 * Renders foulad/docs/mcp-tool-catalog.md from the capability registry: the tools an Assistant connection (manager
 * role) is offered, and whether Read only also gets each one. Pure and deterministic; enforced by
 * __tests__/mcp-capability-reconciliation.unit.spec.ts. Regenerate with UPDATE_MCP_COVERAGE=1.
 */
export function renderMcpToolCatalog(): string {
  const asst = reconcile(accessActor("assistant")), ro = new Set(reconcile(accessActor("read_only")).usable.map((c) => c.name))
  const props = (s: any) => Object.entries(s?.properties ?? {}).map(([k]) => `\`${k}\`${(s.required ?? []).includes(k) ? "*" : ""}`).join(", ") || "none"
  const cell = (t: string) => t.replace(/\|/g, "/").replace(/\s+/g, " ").trim()
  const rows = [...asst.usable].sort((a, b) => a.name.localeCompare(b.name)).map((c) => {
    const d = describeCapability(c)
    const kind = c.humanApproval ? "**proposal (approver runs it)**" : c.action === "sensitive" ? "**sensitive (approval)**" : c.action
    return `| \`${toolNameOf(c.name)}\` | ${kind} | \`${c.scope}\` | ${c.tenantScoped ? c.minRole : "none"} | ${ro.has(c.name) ? "yes" : "no"} | ${props(d.input_schema)} | ${cell(c.description)} |`
  })
  return `# MCP tool catalog (generated)

Generated from the capability registry by \`UPDATE_MCP_COVERAGE=1 TEST_TYPE=unit NODE_OPTIONS=--experimental-vm-modules npx jest --runInBand mcp-capability-reconciliation\` in \`apps/backend\`. Do not edit by hand; the spec fails when this file differs from the registry.

${asst.usable.length} capability tools + ${GATEWAY_META_TOOLS.length} gateway session tools (\`select_business\`, \`current_business\`) are offered to an Assistant connection (manager role). A Read only connection (viewer role) is offered the ${ro.size} tools marked "yes" in the Read only column.
MCP tool name = capability name with dots replaced by underscores. \`*\` = required. Tenant-scoped tools also accept \`tenant\`; writes also take \`idempotency_key\`* and \`dry_run\`; approval tools also take \`reason\`.
Business module, plan and entitlement checks run per business at call time: a listed tool can be refused for a business without the module or plan. Capabilities that are never offered to assistants (people only, platform only, owner role, payment scope) are listed with their reasons in [mcp-coverage.md](mcp-coverage.md).

| MCP tool | Kind | Scope | Min role | Read only | Inputs | Description |
| --- | --- | --- | --- | --- | --- | --- |
| \`select_business\` | session | none | none | yes | \`tenant\`* | Sets the default business for the MCP session (validated against your memberships). |
| \`current_business\` | session | none | none | yes | none | Shows the selected business. |
${rows.join("\n")}

## Credential presets

- **read_only**: all \`*:read\` scopes, viewer role.
- **assistant** (operator preset): all grantable scopes except \`payments:sensitive\`, manager role.
- **custom**: any subset of scopes (Admin API).

Roles per business: \`viewer < operator < manager < owner\`. A call needs the scope **and** the role.
`
}
