jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import golden from "./fixtures/legacy-themes.golden.json"
import { THEMES, themeOf, Section } from "../website"
import { MANIFESTS, LATEST, manifestOf, loadManifests, legacyTheme, validateStarterSections, resolveSite, overlayIsLive, safeOverlay, type PublicSite, type SiteOverlay } from "../themes"
import { contrast, textOn, usableAsBackground } from "../themes/contrast"
import { getCapability } from "../capabilities"
import { appleDecodeSchema } from "./apple-website-schema-decoder"

const LEGACY = ["retail", "services", "salon", "boutique", "cafe", "noir", "hybrid"]

describe("theme manifests (loader and CI validation)", () => {
  it("the seven legacy themes are version 1 manifests that project to byte-identical theme objects", () => {
    for (const id of LEGACY) expect(manifestOf(id, 1)).toBeDefined()
    expect(JSON.stringify(THEMES.filter((t) => LEGACY.includes(t.id)))).toBe(JSON.stringify(golden))
  })
  it("every manifest is valid, filed under its id and version, and its starter sections are valid sections", () => {
    expect(MANIFESTS.length).toBeGreaterThanOrEqual(7)
    expect(() => validateStarterSections(MANIFESTS, Section)).not.toThrow()
    expect(new Set(LATEST.map((m) => m.id)).size).toBe(LATEST.length)
  })
  it("refuses an invalid, mis-filed or duplicate manifest", () => {
    const ok = JSON.parse(JSON.stringify(manifestOf("retail")))
    expect(() => loadManifests([{ file: "retail/1.json", data: ok }])).not.toThrow()
    expect(() => loadManifests([{ file: "retail/2.json", data: ok }])).toThrow(/must be filed as retail\/1.json/)
    expect(() => loadManifests([{ file: "retail/1.json", data: ok }, { file: "retail/1.json", data: ok }])).toThrow(/Duplicate/)
    expect(() => loadManifests([{ file: "retail/1.json", data: { ...ok, variants: { ...ok.variants, hero: "parallax" } } }])).toThrow(/Invalid theme manifest/)
    expect(() => loadManifests([{ file: "retail/1.json", data: { ...ok, version: "1" } }])).toThrow(/Invalid theme manifest/)
    expect(() => loadManifests([{ file: "retail/1.json", data: { ...ok, starter_sections: [{ type: "service_list" }] } }])).toThrow(/not a supported section/)
    expect(() => validateStarterSections([{ ...ok, starter_sections: [{ type: "hero" }] }], Section)).toThrow(/starter_sections\[0\]/)
  })
  it("projects the legacy theme object key for key (Apple decodes it strictly)", () => {
    const t = legacyTheme(manifestOf("noir")!)
    expect(Object.keys(t)).toEqual(["id", "version", "name", "description", "layout", "modules", "sections", "defaults"])
    expect(Object.keys(t.defaults)).toEqual(["colors", "radius", "font_latin", "font_arabic"])
    expect(Number.isInteger(t.version)).toBe(true)
    expect(themeOf("noir")).toEqual(t)
  })
})

describe("website.schema stays decodable by Sedra-Apple Builds 12-15", () => {
  it("passes the decoder contract (required fields, names and types)", async () => {
    const out = await getCapability("website.schema")!.handler({} as any, { part: "all" } as any)
    const decoded = appleDecodeSchema(out)
    for (const id of LEGACY) expect(decoded.themes.map((t) => t.id)).toContain(id)
  })
  it("the decoder contract itself rejects a breaking change", () => {
    expect(() => appleDecodeSchema({ format_version: 2, animations: [], feature_icons: [], fonts: { latin: [], arabic: [] }, themes: [{ id: "x", name: "X", modules: [], sections: [], version: "1" }] })).toThrow(/version/)
    expect(() => appleDecodeSchema({ format_version: 2, animations: [], feature_icons: [], fonts: { latin: [] }, themes: [] })).toThrow(/arabic/)
  })
})

describe("site resolver (manifest, then SiteConfig, then the overlay slot)", () => {
  const base: PublicSite = { mode: "published", version: 4, published_at: "2026-12-01T10:00:00.000Z", theme: { id: "retail", version: 1, layout: "grid" }, config: { branding: { colors: { accent: "#C9A227" } }, home: { sections: [] } } }
  const ov = (over: Partial<SiteOverlay> = {}): SiteOverlay => ({ id: "cmp_1", state: "scheduled", starts_at: "2026-12-10T00:00:00.000Z", ends_at: "2026-12-12T00:00:00.000Z", overlay: { accent: "#0B6E4F", announcement: { en: "National Day", ar: "العيد الوطني" } }, ...over })

  it("with no overlay the payload is returned unchanged (byte-identical store response)", () => {
    const snapshot = JSON.stringify(base)
    const r = resolveSite(base, null)
    expect(r).toBe(base)
    expect(JSON.stringify(r)).toBe(snapshot)
    expect("campaign" in r).toBe(false)
  })
  it("shows a scheduled or active overlay only inside its window, checked at read time", () => {
    expect(resolveSite(base, ov(), new Date("2026-12-09T23:59:59Z")).campaign).toBeNull()
    expect(resolveSite(base, ov(), new Date("2026-12-10T00:00:00Z")).campaign?.id).toBe("cmp_1")
    expect(resolveSite(base, ov({ state: "active" }), new Date("2026-12-11T12:00:00Z")).campaign?.overlay.announcement?.ar).toBe("العيد الوطني")
    expect(resolveSite(base, ov(), new Date("2026-12-12T00:00:00Z")).campaign).toBeNull()
    for (const state of ["draft", "pending_approval", "cancelled", "failed", "expired"]) expect(overlayIsLive(ov({ state }), new Date("2026-12-11T00:00:00Z"))).toBe(false)
  })
  it("never touches the merchant's configuration (expiry restores customisations by construction)", () => {
    const snapshot = JSON.stringify(base)
    resolveSite(base, ov(), new Date("2026-12-11T00:00:00Z"))
    expect(JSON.stringify(base)).toBe(snapshot)
  })
  it("keeps an overlay accent only when text on it can reach AA", () => {
    expect(safeOverlay({ accent: "#0B6E4F" }).accent).toBe("#0B6E4F")
    expect(safeOverlay({ accent: "#777777" }).accent).toBeUndefined()
    expect(safeOverlay({ accent: "red" as any }).accent).toBeUndefined()
  })
})

describe("contrast helpers (WCAG 2.2)", () => {
  it("matches the reference ratios", () => {
    expect(contrast("#000000", "#FFFFFF")).toBeCloseTo(21, 5)
    expect(contrast("#777777", "#FFFFFF")).toBeCloseTo(4.48, 2)
    expect(contrast("#5E5CE6", "#111111")).toBeLessThan(4.5)
    expect(textOn("#F2B705").color).toBe("#111111")
    expect(textOn("#0F4C3A").color).toBe("#ffffff")
    expect(usableAsBackground("#777777")).toBe(false)
  })
})
