import fs from "fs"
import path from "path"
import "../lib/foulad/capabilities"
import { listCapabilities } from "../lib/foulad/registry"
import { CAPABILITY_EXEMPT, ROUTE_COVERAGE } from "../lib/foulad/mcp-coverage"
import { PERMISSIONS } from "../lib/foulad/permissions"

/**
 * Generates foulad/docs/mcp-coverage.md: the merchant capability coverage matrix (Sedra app, API, MCP, roles,
 * permissions, approvals, limitations, tests) from the live registry. Run: npx medusa exec ./src/scripts/mcp-matrix.ts
 */
export default async function () {
  const root = path.resolve(__dirname, "../../../..")
  const e2e = path.join(root, "tools/e2e")
  const suites = fs.readdirSync(e2e).filter((f) => f.endsWith(".mjs")).map((f) => [f.replace(/-acceptance\.mjs$|\.mjs$/, ""), fs.readFileSync(path.join(e2e, f), "utf8")] as const)
  const routesFor = (cap: string) => Object.entries(ROUTE_COVERAGE).filter(([, v]) => "capability" in v && v.capability === cap).map(([k]) => k)
  const caps = listCapabilities().filter((c) => !c.platformOnly).sort((a, b) => a.name.localeCompare(b.name))
  const rows = caps.map((c) => {
    const exempt = CAPABILITY_EXEMPT[c.name] ?? c.mcpExempt
    const mcp = c.humanOnly ? "no (exempt)" : c.humanApproval ? "proposal" : c.action === "sensitive" ? "approval" : "yes"
    const role = `${c.minRole}${c.permission ? ` + ${c.permission} (default ${PERMISSIONS[c.permission].default_min_role})` : ""}`
    const approval = c.humanApproval ? "AI: approval, runs as the approving person" : c.action === "sensitive" ? "AI: approval" : c.apiClientApproval ? `AI: approval for ${c.apiClientApproval.reason}; dry_run + idempotency` : c.action === "read" ? "-" : "dry_run + idempotency"
    const tests = suites.filter(([, src]) => src.includes(`"${c.name}"`) || src.includes(`/${c.name}`)).map(([n]) => n)
    const r = routesFor(c.name)
    return `| ${c.name.split(".")[0]} | \`${c.name}\` | yes${r.length ? ` (${r.map((x) => `\`${x}\``).join(", ")})` : " (invoke)"} | yes | ${mcp} | ${role} | ${approval} | ${exempt ?? (c.humanOnly ? "people only" : "-")} | ${tests.join(", ") || "-"} |`
  })
  const exemptRoutes = Object.entries(ROUTE_COVERAGE).filter(([, v]) => "exempt" in v).map(([k, v]) => `| \`${k}\` | ${(v as any).exempt} |`)
  const md = `# Merchant capability coverage (generated)

Generated from the capability registry by \`npx medusa exec ./src/scripts/mcp-matrix.ts\`. Do not edit by hand.
\`src/lib/foulad/__tests__/mcp-coverage.unit.spec.ts\` fails the build when a merchant route or people-only capability has no MCP coverage or documented exemption.

- **Sedra app**: every capability is reachable through \`POST /sedra/app/invoke/{capability}\`; dedicated routes are listed.
- **API**: Agent API \`POST /sedra/agent/invoke/{capability}\` (same pipeline).
- **MCP**: \`yes\` = tool available to AI assistants; \`approval\` = the call creates an approval request; \`proposal\` = money action, approved and executed as the approving person; \`no (exempt)\` = people only (reason given).
- Platform administration capabilities are never offered to merchant AI and are not listed.

Totals: ${rows.length} merchant capabilities; ${caps.filter((c) => !c.humanOnly).length} available to AI (${caps.filter((c) => c.humanApproval || c.action === "sensitive").length} only as approvals or proposals); ${caps.filter((c) => c.humanOnly).length} people only.

| Domain | Capability | Sedra app | API | MCP | Role / permission | Approval | Limitation / exemption | Tests |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
${rows.join("\n")}

## App routes without MCP equivalent (documented exemptions)

| Route | Reason |
| --- | --- |
${exemptRoutes.join("\n")}
`
  fs.writeFileSync(path.join(root, "docs/mcp-coverage.md"), md)
  console.log(`[mcp-matrix] ${rows.length} capabilities written to docs/mcp-coverage.md`)
}
