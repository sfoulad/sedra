/**
 * Release labels (enable by default, owner directive 2026-12-05): every catalogue key and every business module says
 * whether it is available, beta or coming, so a page never promises a feature that is not built.
 */
jest.mock("../plans", () => ({ resolvePlan: async () => null }))
import { BUSINESS_MODULE } from "../../../modules/business"
import { releaseLabel } from "../commercial-catalogue"
import { MODULES, moduleStates } from "../business-modules"
import { entitlementCatalog } from "../entitlement-catalog"

describe("releaseLabel", () => {
  it("planned availability is coming (a real planned key)", () => {
    const planned = entitlementCatalog().find((d) => d.availability === "planned")!
    expect(planned).toBeDefined()
    expect(releaseLabel(planned)).toEqual({ label: "coming", beta: false })
  })
  it("a built key whose enforcement is only recorded is beta (remove_branding)", () => {
    const d = entitlementCatalog().find((x) => x.key === "features.remove_branding")!
    expect(d).toMatchObject({ availability: "available", enforcement: "recorded" })
    expect(releaseLabel(d)).toEqual({ label: "beta", beta: true })
  })
  it("a built and enforced key is available (website_publishing)", () => {
    const d = entitlementCatalog().find((x) => x.key === "features.website_publishing")!
    expect(releaseLabel(d)).toEqual({ label: "available", beta: false })
  })
  it("preview availability and planned enforcement are beta; planned availability wins over enforcement", () => {
    expect(releaseLabel({ availability: "preview", enforcement: "enforced" })).toEqual({ label: "beta", beta: true })
    expect(releaseLabel({ availability: "available", enforcement: "planned" })).toEqual({ label: "beta", beta: true })
    expect(releaseLabel({ availability: "planned", enforcement: "recorded" })).toEqual({ label: "coming", beta: false })
    expect(releaseLabel({ availability: "available" })).toEqual({ label: "available", beta: false })
  })
})

describe("module list label", () => {
  const container = { resolve: (k: string) => (k === BUSINESS_MODULE ? { listBusinessModules: async () => [], listEntitlementOverrides: async () => [] } : undefined) }
  it("planned -> coming, preview -> beta, otherwise available; beta stays the boolean of preview", async () => {
    const { modules } = await moduleStates(container, "ten_1")
    expect(modules).toHaveLength(MODULES.length)
    for (const m of modules) {
      const expected = m.status === "planned" ? "coming" : m.status === "preview" ? "beta" : "available"
      expect([m.id, m.label]).toEqual([m.id, expected])
      expect(m.beta).toBe(m.status === "preview")
    }
    expect(new Set(modules.map((m) => m.label)).has("coming")).toBe(true)
    expect(modules.find((m) => m.id === "commerce.physical")!.label).toBe("available")
  })
})
