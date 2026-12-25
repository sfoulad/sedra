jest.mock("../scope", () => ({ TenantScope: {} }))

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { getCapability, listCapabilities } from "../capabilities"
import { WEBSITE_MODULE } from "../../../modules/website"
import { TENANT_MODULE } from "../../../modules/tenant"
import path from "path"
import { PREVIEW_DEVICES, PREVIEW_ORIGIN, maxUnbrokenRun, previewFindings, previewFrameUrl, previewTargets, viewportOf } from "../website-preview"

const cfg = (over: any = {}) => ({
  branding: { store_name: { en: "Shop" }, colors: { primary: "#1a5c3a", accent: "#e0a030", background: "#ffffff", surface: "#f5f5f5", text: "#111111", muted: "#555555" }, ...(over.branding ?? {}) },
  announcement: over.announcement ?? null,
  home: { sections: over.sections ?? [{ type: "hero", id: "sec_a", anchor: "top", title: { en: "Welcome", ar: "اهلا" }, image_url: "https://x/y.jpg", image_mobile_url: "https://x/m.jpg" }] },
  pages: over.pages ?? [{ slug: "about", title: { en: "About", ar: "عنا" }, sections: [] }],
  navigation: over.navigation ?? { header: [], footer: [] },
})

/** A container that records every call; any module method outside the read allow-list fails the test. */
function recorder(site: any) {
  const calls: string[] = []
  const READS = new Set(["listWebsites", "retrieveTenant", "createWebsites"])
  const mod = new Proxy({}, { get: (_t, k: string) => (...a: any[]) => { calls.push(k); if (!READS.has(k)) throw new Error(`write or unexpected call ${k}`); return k === "listWebsites" ? [site] : { id: "t1" } } })
  return { calls, container: { resolve: (k: string) => (k === WEBSITE_MODULE || k === TENANT_MODULE || k === ContainerRegistrationKeys.PG_CONNECTION ? mod : mod) } }
}

const LINK_PART = ["preview", "sample"].join("-")

describe("website preview: frame URL", () => {
  it("is built only on the Sedra origin and refuses anything else", () => {
    expect(PREVIEW_ORIGIN).toBe("https://sedra.one")
    expect(previewFrameUrl("qa-shop", { token: LINK_PART, lang: "ar" })).toBe(`https://sedra.one/qa-shop/?lang=ar&preview=${LINK_PART}`)
    expect(previewFrameUrl("qa-shop", { page: "about", anchor: "top" })).toBe("https://sedra.one/qa-shop/pages/about#top")
    for (const bad of [null, undefined, "", "x", "evil.com/x", "a/../b", "UPPER", "a--b".replace("--", "_")]) expect(previewFrameUrl(bad as any)).toBeNull()
    expect(previewFrameUrl("qa-shop", { token: "abc" })).toBeNull()
    expect(previewFrameUrl("qa-shop", { page: "../x" })).toBeNull()
    expect(previewFrameUrl("qa-shop", { token: LINK_PART })!.startsWith("https://sedra.one/")).toBe(true)
  })
  it("real device viewports, portrait and landscape", () => {
    expect(viewportOf("mobile", "portrait")).toEqual({ width: 390, height: 844 })
    expect(viewportOf("mobile", "landscape")).toEqual({ width: 844, height: 390 })
    expect(viewportOf("tablet", "portrait")).toEqual({ width: 820, height: 1180 })
    expect(viewportOf("desktop", "landscape")).toEqual({ width: 1440, height: 900 })
    expect(Object.keys(PREVIEW_DEVICES)).toEqual(["mobile", "tablet", "desktop"])
  })
})

describe("website preview: automated checks", () => {
  it("finds overflow on a phone only, by device width", () => {
    const long = "A".repeat(60)
    const f = previewFindings(cfg({ sections: [{ type: "text", title: { en: long }, body: { en: "x" } }] }))
    expect(f.filter((x) => x.category === "horizontal_overflow").map((x) => x.device)).toEqual(["mobile"])
    expect(maxUnbrokenRun(390)).toBeLessThan(maxUnbrokenRun(820))
  })
  it("flags contrast, unreadable text, missing images, controls and missing Arabic (RTL)", () => {
    const f = previewFindings(cfg({
      branding: { colors: { primary: "#1a5c3a", accent: "#e0a030", background: "#ffffff", surface: "#f5f5f5", text: "#dddddd", muted: "#eeeeee" } },
      sections: [{ type: "hero", layout: "split", title: { en: "Hi" }, cta: { label: { en: "Go" }, href: "/x" } }, { type: "image_banner", image_url: "https://x/a.jpg", href: "/p" }],
      navigation: { header: [{ label: { en: "Home" }, href: "/" }], footer: [] },
    }))
    const cats = new Set(f.map((x) => x.category))
    for (const c of ["insufficient_contrast", "unreadable_text", "missing_images", "inaccessible_controls", "right_to_left"]) expect(cats.has(c as any)).toBe(true)
    expect(f.some((x) => x.category === "right_to_left" && x.locale === "ar")).toBe(true)
    expect(f.some((x) => x.code === "control_without_label" && x.locale === "ar")).toBe(true)
  })
  it("a clean Arabic and English page has no findings", () => {
    expect(previewFindings(cfg())).toEqual([])
  })
  it("never claims a measurement: every category is reported as not measured", async () => {
    const { container } = recorder({ id: "s", tenant_id: "t1", address: "qa-shop", theme_id: "sedra", theme_version: 1, draft: cfg(), published: cfg(), published_version: 1, unpublished_at: null })
    const r: any = await getCapability("website.preview_report")!.handler({ container, tenantId: "t1" } as any, { target: "draft", device: "all", locale: "both" } as any)
    expect(r.coverage).toHaveLength(8)
    expect(r.coverage.every((c: any) => c.measured === false)).toBe(true)
  })
  it("lists pages and section anchors for the selectors", () => {
    const t = previewTargets(cfg())
    expect(t.map((p) => p.slug)).toEqual([null, "about"])
    expect(t[0].sections[0]).toMatchObject({ id: "sec_a", anchor: "top", type: "hero" })
  })
})

describe("website.preview_report capability", () => {
  const site = { id: "s", tenant_id: "t1", address: "qa-shop", theme_id: "sedra", theme_version: 1, draft: cfg(), published: null, published_version: null, unpublished_at: null }
  it("is a read capability, no approval, viewer, with a description inside the drift budget", () => {
    const c: any = getCapability("website.preview_report")
    expect(c.action).toBe("read")
    expect(c.requiresApproval).toBeFalsy()
    expect(c.minRole).toBe("viewer")
    expect(c.description.length).toBeLessThan(2100)
  })
  it("only reads: draft, published state, approvals and orders are untouched (every write call would throw)", async () => {
    const { container, calls } = recorder(site)
    const r: any = await getCapability("website.preview_report")!.handler({ container, tenantId: "t1" } as any, { target: "draft", device: "mobile", locale: "ar" } as any)
    expect(r.available).toBe(true)
    expect(r.devices.map((d: any) => d.id)).toEqual(["mobile"])
    expect(r.locales).toEqual([{ locale: "ar", dir: "rtl" }])
    expect(calls.every((c) => c === "listWebsites")).toBe(true)
    expect(r.frame_url).toBeNull()
    expect(JSON.stringify(r)).not.toMatch(/preview_token|bearer|secret/i)
  })
  it("published target frames the sedra.one address only while the site is live", async () => {
    const live = { ...site, published: cfg(), published_version: 3 }
    const a: any = await getCapability("website.preview_report")!.handler({ container: recorder(live).container, tenantId: "t1" } as any, { target: "published", device: "all", locale: "both" } as any)
    expect(a.frame_url).toBe("https://sedra.one/qa-shop/")
    const b: any = await getCapability("website.preview_report")!.handler({ container: recorder({ ...live, unpublished_at: new Date() }).container, tenantId: "t1" } as any, { target: "published", device: "all", locale: "both" } as any)
    expect(b.frame_url).toBeNull()
    const c: any = await getCapability("website.preview_report")!.handler({ container: recorder(site).container, tenantId: "t1" } as any, { target: "published", device: "all", locale: "both" } as any)
    expect(c.available).toBe(false)
  })
  it("website.preview_link adds frame_url on the Sedra origin and writes only the preview token columns", async () => {
    const writes: any[] = []
    const mod = { listWebsites: async () => [site], updateWebsites: async (x: any) => { writes.push(x); return x }, listDomains: async () => [], retrieveTenant: async () => ({ id: "t1" }) }
    const container = { resolve: () => mod }
    const r: any = await getCapability("website.preview_link")!.handler({ container, tenantId: "t1" } as any, {} as any)
    expect(r.frame_url).toMatch(/^https:\/\/sedra\.one\/qa-shop\/\?preview=[A-Za-z0-9_-]{20,}$/)
    expect(writes).toHaveLength(1)
    expect(Object.keys(writes[0]).sort()).toEqual(["id", "preview_expires_at", "preview_params", "preview_token_hash"])
  })
})

describe("widget tool allow-list against the capability registry", () => {
  // Loaded by path at run time (not an import) so the backend tsc project does not compile the gateway's sources.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { WIDGET_TOOLS, WIDGET_CALLABLE_TOOLS } = require(path.join(__dirname, "../../../../../mcp-gateway/src/widgets.ts")) as any
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { toolName } = require(path.join(__dirname, "../../../../../mcp-gateway/src/tools.ts")) as any
  const cap = (tool: string) => listCapabilities().find((c) => toolName(c.name) === tool) as any
  it("every tool the widget itself may call is a read capability: no write, no approval, no money", () => {
    expect(WIDGET_CALLABLE_TOOLS).toEqual(["website_preview_report"])
    for (const t of WIDGET_CALLABLE_TOOLS) { const c = cap(t); expect(c).toBeTruthy(); expect(c.action).toBe("read"); expect(c.requiresApproval).toBeFalsy(); expect(c.tenantScoped).toBe(true) }
  })
  it("every write-class tool that carries widget metadata is hidden from the widget", () => {
    for (const [name, w] of Object.entries<any>(WIDGET_TOOLS)) {
      const c = cap(name)
      expect(c).toBeTruthy()
      if (c.action !== "read") expect(w.visibility).toEqual(["model"])
    }
  })
  it("the report resolves its site by the caller's tenant only", async () => {
    const seen: any[] = []
    const mod = { listWebsites: async (f: any) => { seen.push(f); return [{ id: "s", tenant_id: f.tenant_id, address: "qa-shop", theme_id: "sedra", theme_version: 1, draft: cfg(), published: null, unpublished_at: null }] } }
    await getCapability("website.preview_report")!.handler({ container: { resolve: () => mod }, tenantId: "t_mine" } as any, { target: "draft", device: "all", locale: "both" } as any)
    expect(seen).toEqual([{ tenant_id: "t_mine" }])
  })
})
