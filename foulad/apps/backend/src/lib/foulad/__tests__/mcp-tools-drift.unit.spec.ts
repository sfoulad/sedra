jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { listCapabilities } from "../capabilities"
import { describeCapability } from "../registry"
import path from "path"

// Loaded by path at run time (not an import) so the backend tsc project does not compile the gateway's sources.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { mcpCapabilities, toMcpTool, toolName } = require(path.join(__dirname, "../../../../../mcp-gateway/src/tools.ts")) as any

/**
 * Drift between the capability registry and what the MCP gateway lists (tools/list). Runs the gateway's own
 * toMcpTool over the real registry, so a new capability, a renamed flag or a changed hint cannot silently disagree.
 */
const caps = listCapabilities()
const described = caps.map((c) => ({ cap: c, d: { ...describeCapability(c), usable: true } }))
const listed = described.filter(({ d }) => mcpCapabilities([d as any]).length === 1)

describe("MCP tools vs capability registry", () => {
  it("lists no human-only or platform-only capability", () => {
    const names = new Set(mcpCapabilities(described.map((x) => x.d as any)).map((c) => c.name))
    for (const { cap } of described) if (cap.humanOnly || cap.platformOnly) expect(names.has(cap.name)).toBe(false)
  })

  it("every listed tool has a unique valid name, a title, an output schema and all four annotations", () => {
    const seen = new Set<string>()
    for (const { d } of listed) {
      const t: any = toMcpTool(d as any)
      expect(t.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
      expect(seen.has(t.name)).toBe(false)
      seen.add(t.name)
      expect(t.name).toBe(toolName(d.name))
      expect(t.title).toBeTruthy()
      expect(t.outputSchema?.type).toBe("object")
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) expect(typeof t.annotations[k]).toBe("boolean")
    }
  })

  it("readOnlyHint is true exactly for reads; reads are never destructive and always idempotent", () => {
    for (const { cap, d } of listed) {
      const a = (toMcpTool(d as any) as any).annotations
      expect(a.readOnlyHint).toBe(cap.action === "read")
      if (cap.action === "read") expect(a).toMatchObject({ destructiveHint: false, idempotentHint: true })
    }
  })

  it("every sensitive or approval-gated capability is marked destructive (money, deletion, publication)", () => {
    for (const { cap, d } of listed) {
      if (cap.action === "sensitive" || d.requires_approval || cap.apiClientApproval) expect((toMcpTool(d as any) as any).annotations.destructiveHint).toBe(true)
    }
  })

  it("part-gated capabilities (apiClientApproval) are described as such and say so in the tool description", () => {
    const gated = listed.filter(({ cap }) => cap.apiClientApproval)
    expect(gated.length).toBeGreaterThan(0)
    for (const { cap, d } of gated) {
      expect((d as any).assistant_approval?.reason).toBe(cap.apiClientApproval!.reason)
      expect((toMcpTool(d as any) as any).description).toContain("May create an approval request")
    }
  })

  it("dry_run is advertised if and only if the capability implements a preview", () => {
    for (const { cap, d } of listed) {
      const t: any = toMcpTool(d as any)
      const advertised = !!t.inputSchema.properties.dry_run
      expect(advertised).toBe(cap.action !== "read" && typeof cap.preview === "function")
      expect([cap.name, t.description.includes("Supports dry_run. Scope:")]).toEqual([cap.name, advertised])
    }
  })

  it("writes require an idempotency_key; reads never do", () => {
    for (const { cap, d } of listed) {
      const t: any = toMcpTool(d as any)
      expect(!!t.inputSchema.required?.includes("idempotency_key")).toBe(cap.action !== "read")
    }
  })

  it("descriptions stay within the length budget (ratchet: lower it as the longest are trimmed)", () => {
    const BUDGET = 2100
    const over = listed.map(({ d }) => ({ n: d.name, len: (toMcpTool(d as any) as any).description.length })).filter((x) => x.len > BUDGET)
    expect(over).toEqual([])
  })
})
