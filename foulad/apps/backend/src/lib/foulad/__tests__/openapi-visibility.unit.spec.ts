/**
 * The unauthenticated OpenAPI document describes only released, approved operations; the complete specification is for
 * platform administrators. Visibility never replaces authorisation (that is the capability pipeline's job on every call).
 */
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { listCapabilities, listEnabledCapabilities } from "../capabilities"
import { buildAgentOpenApi } from "../openapi-document"
import { PUBLIC_AGENT_CAPABILITIES, isPublicAgentCapability } from "../public-agent-operations"

const SERVER = "https://api.example.test"
const pub = buildAgentOpenApi("public", SERVER)
const internal = buildAgentOpenApi("internal", SERVER)
const nameOf = (path: string) => path.replace("/sedra/agent/invoke/", "")
const ops = (doc: any) => Object.values<any>(doc.paths).map((p) => p.post)

describe("public OpenAPI document", () => {
  it("describes exactly the approved public operations", () => {
    expect(Object.keys(pub.paths).map(nameOf).sort()).toEqual([...PUBLIC_AGENT_CAPABILITIES].sort())
  })

  it("keeps every previously released public operation (the list may grow by review, never shrink)", () => {
    expect(PUBLIC_AGENT_CAPABILITIES.length).toBeGreaterThanOrEqual(135)
    expect(new Set(PUBLIC_AGENT_CAPABILITIES).size).toBe(PUBLIC_AGENT_CAPABILITIES.length)
    for (const n of ["customers.search", "tenants.list", "orders.list"]) expect(pub.paths[`/sedra/agent/invoke/${n}`]).toBeTruthy()
  })

  it("every approved operation is a real, enabled capability that is neither human-only nor platform-only", () => {
    const enabled = new Map(listEnabledCapabilities().map((c) => [c.name, c]))
    for (const n of PUBLIC_AGENT_CAPABILITIES) {
      const c = enabled.get(n)
      expect(c).toBeTruthy()
      expect(c!.humanOnly).toBeFalsy()
      expect(c!.platformOnly).toBeFalsy()
    }
  })

  it("excludes every human-only, platform-only and unapproved operation (negative control: they exist in the registry)", () => {
    const all = listEnabledCapabilities()
    const restricted = all.filter((c) => c.humanOnly || c.platformOnly)
    const unapproved = all.filter((c) => !isPublicAgentCapability(c.name))
    expect(restricted.length).toBeGreaterThan(0)
    expect(unapproved.length).toBeGreaterThan(restricted.length)
    for (const c of unapproved) expect(pub.paths[`/sedra/agent/invoke/${c.name}`]).toBeUndefined()
    expect(Object.keys(pub.paths).length).toBeLessThan(all.length)
  })

  it("carries no restricted-operation metadata and no internal references", () => {
    for (const o of ops(pub)) {
      expect(o).not.toHaveProperty("x-sedra-human-only")
      expect(o).not.toHaveProperty("x-sedra-platform-only")
    }
    const text = JSON.stringify(pub)
    expect(text).not.toMatch(/\/admin|\/foulad|medusa|railway|localhost|127\.0\.0\.1|internal\.|sedra-internal|(sdr|fos)_[A-Za-z0-9]{12,}|sk_(live|test)_/i)
    expect(text).not.toMatch(/human-only|platform-only|platform administrator|reserved for (signed-in )?(humans|people)/i)
    // Negative control: the same patterns do match the internal document, so the scans above can fail.
    expect(JSON.stringify(internal)).toMatch(/human-only|platform-only|platform administrator|\/admin|medusa/i)
  })

  it("is self-contained: every $ref resolves inside the document", () => {
    const refs = [...JSON.stringify(pub).matchAll(/"\$ref":"#\/([^"]+)"/g)].map((m) => m[1].split("/"))
    for (const r of refs) {
      let node: any = pub
      for (const part of r) node = node?.[part]
      expect(node).toBeTruthy()
    }
  })
})

describe("internal OpenAPI document", () => {
  it("describes every enabled capability, restricted ones included, with their flags", () => {
    const enabled = listEnabledCapabilities()
    expect(Object.keys(internal.paths).length).toBe(enabled.length)
    const human = ops(internal).filter((o) => o["x-sedra-human-only"] === true)
    const platform = ops(internal).filter((o) => o["x-sedra-platform-only"] === true)
    expect(human.length).toBe(enabled.filter((c) => c.humanOnly).length)
    expect(human.length).toBeGreaterThan(0)
    expect(platform.length).toBe(enabled.filter((c) => c.platformOnly).length)
  })

  it("is a superset of the public document with the same operation ids", () => {
    for (const [p, item] of Object.entries<any>(pub.paths)) expect(internal.paths[p].post.operationId).toBe(item.post.operationId)
  })

  it("the approved list never names a capability that does not exist", () => {
    const names = new Set(listCapabilities().map((c) => c.name))
    for (const n of PUBLIC_AGENT_CAPABILITIES) expect(names.has(n)).toBe(true)
  })
})
