jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import fs from "fs"
import path from "path"
import "../capabilities"
import { describeCapability } from "../registry"
import { CAPABILITY_EXEMPT, COVERAGE_NOTES } from "../mcp-coverage"
import { GATEWAY_META_TOOLS, reconcile, toolNameOf, whyUnavailable, type UnavailableClass } from "../mcp-reconcile"
import { accessActor, loadCoverageSuites, renderMcpCoverage, renderMcpToolCatalog } from "../mcp-coverage-doc"
import { machineRefused } from "../merchant-only"
import { ACCESS, type Access } from "../ai-connections"
import { ROLE_RANK, hasScope } from "../authz"

/**
 * Drift guard for the capability registry, the capability catalog an AI credential sees and the MCP tool list.
 * It asserts invariants, never counts: the counts are derived (and printed in the generated docs), so adding a
 * capability needs no edit here, while a capability that is exposed wrongly, left unclassified, or missing from the
 * docs fails the build. Regenerate the docs with UPDATE_MCP_COVERAGE=1.
 */
const FOULAD = path.resolve(__dirname, "../../../../../..")
const GATEWAY = path.join(FOULAD, "apps/mcp-gateway/src")
const ACCESSES = Object.keys(ACCESS) as Access[]

describe.each(ACCESSES)("MCP reconciliation: %s connection", (access) => {
  const actor = accessActor(access)
  const r = reconcile(actor)
  const exposedNames = new Set(r.usable.map((c) => c.name))

  it("every exposed tool maps to exactly one capability or is a listed gateway session tool", () => {
    const meta = new Set<string>(GATEWAY_META_TOOLS)
    const seen = new Map<string, string | null>()
    for (const t of r.tools) {
      expect(seen.has(t.tool)).toBe(false) // no duplicate tool names
      seen.set(t.tool, t.capability)
      if (t.capability === null) expect(meta.has(t.tool)).toBe(true)
      else expect(toolNameOf(t.capability)).toBe(t.tool)
    }
    expect(r.tools.length).toBe(r.usable.length + GATEWAY_META_TOOLS.length)
    // A gateway session tool never shadows a capability tool.
    for (const c of r.registry) expect(meta.has(toolNameOf(c.name))).toBe(false)
  })

  it("tool names are valid MCP names and injective over the whole registry", () => {
    const names = new Map<string, string>()
    for (const c of r.registry) {
      const t = toolNameOf(c.name)
      expect(t).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
      expect(names.get(t)).toBeUndefined()
      names.set(t, c.name)
    }
  })

  it("nothing exposed is people-only, platform-only, disabled, above the connection's role or outside its scopes", () => {
    for (const c of r.usable) {
      expect({ n: c.name, humanOnly: !!c.humanOnly }).toEqual({ n: c.name, humanOnly: false })
      expect({ n: c.name, platformOnly: !!c.platformOnly }).toEqual({ n: c.name, platformOnly: false })
      expect({ n: c.name, needsPeoplePermission: machineRefused(c) }).toEqual({ n: c.name, needsPeoplePermission: false })
      expect({ n: c.name, scope: hasScope(actor, c.scope) }).toEqual({ n: c.name, scope: true })
      if (c.tenantScoped) expect({ n: c.name, role: ROLE_RANK[ACCESS[access].role] >= ROLE_RANK[c.minRole] }).toEqual({ n: c.name, role: true })
      if (c.feature) expect(r.enabled).toContain(c)
    }
  })

  it("every approval-gated capability is marked so in its descriptor, and writes always carry an idempotency key", () => {
    for (const c of r.usable) {
      const d = describeCapability(c)
      expect({ n: c.name, a: d.requires_approval }).toEqual({ n: c.name, a: c.action === "sensitive" || !!c.humanApproval })
      expect(d.requires_idempotency_key).toBe(c.action !== "read")
    }
    expect(r.approvalGated.every((c) => c.action !== "read")).toBe(true)
    expect(r.approvalGated.length).toBeLessThanOrEqual(r.usable.length)
  })

  it("every unavailable capability has exactly one class and no genuine gap is left unexplained", () => {
    const all = [...r.unavailable, ...r.unoffered]
    for (const u of all) {
      expect({ n: u.cap.name, v: !!u.verdict }).toEqual({ n: u.cap.name, v: true })
      expect(u.verdict!.rule.length).toBeGreaterThan(5)
    }
    const gaps = all.filter((u) => u.verdict!.class === ("mcp_gap" as UnavailableClass)).map((u) => u.cap.name)
    expect(gaps).toEqual([])
    // Partition: registry = usable + offered-but-unavailable + not offered.
    expect(r.usable.length + r.unavailable.length + r.unoffered.length).toBe(r.registry.length)
    for (const c of r.usable) expect(whyUnavailable(actor, c)).toBeNull()
  })

  it("every human-only and platform-only capability is unavailable, never exposed", () => {
    for (const c of r.registry.filter((x) => x.humanOnly || x.platformOnly)) expect(exposedNames.has(c.name)).toBe(false)
  })
})

describe("MCP reconciliation: across access levels", () => {
  // approvals.revise (scope operations:read) answers a person's request for changes on the assistant's OWN earlier
  // proposal and needs the scope of the original capability (platform.ts): a Read only connection has no proposal to
  // revise, so it can change nothing. It is the only write allowed here; a new entry needs the same reasoning.
  const READ_ONLY_WRITE_ALLOWED = ["approvals.revise"]
  it("a Read only connection exposes no write, approval or proposal tool (bar the listed exception) and is a subset of Assistant", () => {
    const asst = new Set(reconcile(accessActor("assistant")).usable.map((c) => c.name))
    for (const c of reconcile(accessActor("read_only")).usable) {
      expect({ n: c.name, a: READ_ONLY_WRITE_ALLOWED.includes(c.name) ? "read" : c.action }).toEqual({ n: c.name, a: "read" })
      expect(asst.has(c.name)).toBe(true)
    }
  })

  it("every people-only merchant capability has a documented reason", () => {
    const undocumented = reconcile(accessActor("assistant")).registry.filter((c) => c.humanOnly && !c.platformOnly && !c.mcpExempt && !CAPABILITY_EXEMPT[c.name] && !COVERAGE_NOTES[c.name]).map((c) => c.name)
    expect(undocumented).toEqual([])
  })

  it("payment scope is never part of an AI connection (no scope widening)", () => {
    for (const a of ACCESSES) expect(accessActor(a).scopes).not.toContain("payments:sensitive")
  })
})

describe("MCP gateway and docs agree with the registry", () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(...p), "utf8")

  it("the gateway's session tools and tool-name rule are the ones this reconciliation assumes", () => {
    const index = read(GATEWAY, "index.ts")
    const block = index.slice(index.indexOf("const GATEWAY_TOOLS = ["), index.indexOf("/** The MCP server"))
    const names = [...block.matchAll(/^    name: "([a-z_]+)"/gm)].map((m) => m[1])
    expect(names).toEqual([...GATEWAY_META_TOOLS])
    expect(read(GATEWAY, "tools.ts")).toContain('export const toolName = (capability: string) => capability.replace(/\\./g, "_")')
    // The list the gateway exposes is the catalog's usable set minus platform-only and human-only, nothing else.
    expect(read(GATEWAY, "tools.ts")).toContain("caps.filter((c) => c.usable === true && !c.platform_only && !c.human_only)")
  })

  it("mcp-coverage.md equals the generator output, reconciliation table included", () => {
    const out = renderMcpCoverage(loadCoverageSuites(FOULAD))
    if (process.env.UPDATE_MCP_COVERAGE === "1") fs.writeFileSync(path.join(FOULAD, "docs/mcp-coverage.md"), out)
    expect(read(FOULAD, "docs/mcp-coverage.md")).toBe(out)
  })

  it("mcp-tool-catalog.md equals the generator output and names every exposed tool", () => {
    const out = renderMcpToolCatalog()
    if (process.env.UPDATE_MCP_COVERAGE === "1") fs.writeFileSync(path.join(FOULAD, "docs/mcp-tool-catalog.md"), out)
    const doc = read(FOULAD, "docs/mcp-tool-catalog.md")
    expect(doc).toBe(out)
    for (const t of reconcile(accessActor("assistant")).tools) expect(doc).toContain(`| \`${t.tool}\` |`)
  })
})
