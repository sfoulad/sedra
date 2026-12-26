jest.mock("../scope", () => ({
  TenantScope: {}, scopedProductIds: jest.fn(async () => ["prod_mine_1", "prod_mine_2"]), tenantCategoryIds: jest.fn(async () => ["pcat_mine"]),
  assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn(async () => []),
}))
import { WEBSITE_MODULE } from "../../../modules/website"
import { TENANT_MODULE } from "../../../modules/tenant"
import { BOOKING_MODULE } from "../../../modules/booking"
import { BUSINESS_MODULE } from "../../../modules/business"
import { THEMES, draftRevision, validateDraft } from "../website"
import { generationSchema, generatableSections } from "../apple-fm/generation-schema"
import { scanUnsafe } from "../apple-fm/safety"
import { limitsFor } from "../apple-fm/limits"
import { routeTask, ROUTING_TASKS, type RoutingInput } from "../apple-fm/routing"
import { DeviceUsageEvent, MemoryDeviceUsageStore, aggregate, latencyBucket, summarize } from "../apple-fm/device-usage"
import { DEVICE_TOOL_CAPABILITIES, DEVICE_TOOL_FORBIDDEN, deviceTools } from "../apple-fm/device-tools"
import { contrastRatio } from "../apple-fm/shapes"
import { assistedPatch, effectiveAssistedBy } from "../capabilities/website"
import { getCapability } from "../capabilities"

/**
 * Apple Foundation Models contract, Core side (spec D7, docs/contracts/apple-fm.md): guided-generation schemas,
 * validate_draft (writes nothing), the read-only device tools, routing and on-device usage telemetry.
 */

const MEDIA = { id: "med_01JABCDEFGHJKMNPQRSTVWXYZ0", url: "https://media.sedra.one/media/qa-shop/uploads/abc-o.jpg" }
const EXISTING_IMG = "https://images.example.com/legacy-banner.jpg"
const baseDraft = () => ({
  branding: { store_name: { en: "QA Shop", ar: "متجر" }, colors: { primary: "#111111", accent: "#C9A227", background: "#FFFFFF", surface: "#F5F5F7", text: "#1D1D1F", muted: "#6E6E73" }, radius: "8px", font_latin: "Figtree", font_arabic: "Tajawal" },
  announcement: null, seo: { image_url: EXISTING_IMG }, contact: {}, social: [], navigation: { header: [], footer: [] }, footer: { show_locations: true },
  home: { sections: [{ id: "sec_a", type: "hero", title: { en: "Hello", ar: "مرحبا" }, image_url: EXISTING_IMG }, { id: "sec_b", type: "product_collection", limit: 12 }] },
  pages: [],
})

function container(o: { site?: any; noSite?: boolean } = {}) {
  const writes: string[] = []
  const site = o.noSite ? null : (o.site ?? { id: "site_1", tenant_id: "ten_qa", theme_id: "retail", draft: baseDraft(), published: null })
  const website = {
    listWebsites: jest.fn(async () => (site ? [site] : [])),
    listMediaAssets: jest.fn(async (f: any) => (f.id ? [MEDIA].filter((m) => f.id.includes(m.id)) : f.url ? [MEDIA].filter((m) => f.url.includes(m.url)) : [MEDIA])),
    listDomains: jest.fn(async (f: any) => (f.is_primary ? [] : [{ hostname: "shop.qa.example" }])),
    createWebsites: jest.fn(async () => { writes.push("createWebsites") }),
    updateWebsites: jest.fn(async () => { writes.push("updateWebsites") }),
    createWebsiteVersions: jest.fn(async () => { writes.push("createWebsiteVersions") }),
  }
  const tenants = { retrieveTenant: jest.fn(async () => ({ id: "ten_qa", name: "QA Shop", settings: { test_business: true } })) }
  const booking = { listBookingServices: jest.fn(async () => []) }
  const pg = { raw: jest.fn(async () => { writes.push("pg.raw"); return { rows: [] } }) }
  // Only commerce.physical is active (reservations is not).
  const business = { listBusinessModules: async () => [{ module_id: "commerce.physical", status: "enabled" }], listPlans: async () => [{ code: "p", version: 1, name: "P", entitlements: { modules: { "commerce.physical": true }, features: {}, limits: {} } }], listEntitlementOverrides: async () => [] }
  const map: Record<string, any> = { [BUSINESS_MODULE]: business, [WEBSITE_MODULE]: website, [TENANT_MODULE]: tenants, [BOOKING_MODULE]: booking, __pg_connection__: pg }
  return { c: { resolve: (k: string) => { if (k in map) return map[k]; if (k === "__pg_connection__" || /pg/i.test(k)) return pg; throw new Error(`unregistered ${k}`) } }, writes, website }
}

const heroPatch = (title = "Fresh coffee, delivered") => ({ home: { sections: [{ id: "sec_a", type: "hero", title: { en: title }, image_media_id: MEDIA.id }, { id: "sec_b", type: "product_collection", product_ids: ["prod_mine_1"], limit: 8 }] } })

/* ------------------------------------------------------------------ generation schema */

describe("guided-generation schema", () => {
  const walk = (s: any, fn: (node: any, key: string) => void, key = "") => {
    if (!s || typeof s !== "object") return
    fn(s, key)
    for (const [k, v] of Object.entries(s)) if (v && typeof v === "object") walk(v, fn, k)
  }
  const ALLOWED_KEYWORDS = new Set(["type", "properties", "required", "additionalProperties", "enum", "const", "items", "minItems", "maxItems", "minimum", "maximum", "maxLength", "minLength", "pattern", "anyOf", "description", "exclusiveMinimum", "exclusiveMaximum"])
  const every = (id: string) => [
    generationSchema("site", id), generationSchema("copy", id), generationSchema("campaign_overlay", id),
    ...generatableSections(THEMES.find((t) => t.id === id)!).map((st) => generationSchema("section", id, st)),
  ]

  it.each(THEMES.map((t) => t.id))("theme %s: every target fits the 4,096-token context (<= 1,500 tokens) and the DynamicGenerationSchema subset", (id) => {
    for (const g of every(id)) {
      expect(g.error).toBeUndefined()
      expect(g.theme.id).toBe(id)
      expect([g.target, g.section_type, g.approx_tokens <= 1500]).toEqual([g.target, g.section_type, true])
      expect(g.approx_tokens).toBe(Math.ceil(JSON.stringify(g.schema).length / 4) + Math.ceil(JSON.stringify(g.instructions.en).length / 4))
      walk(g.schema, (node, parent) => {
        if (parent === "properties") return // property names, not keywords
        for (const k of Object.keys(node)) if (!/^\d+$/.test(k)) expect([k, ALLOWED_KEYWORDS.has(k)]).toEqual([k, true])
        expect(node.$ref).toBeUndefined()
        expect(node.default).toBeUndefined()
        expect(node.format).toBeUndefined()
      })
    }
  })

  it("schemas reject URLs: images only by media id; links inside the store or https; English only", () => {
    const banner = generationSchema("section", "retail", "image_banner")
    expect(JSON.stringify(banner.schema)).not.toContain("image_url")
    expect(banner.schema.properties.image_media_id.pattern).toBeDefined()
    const gallery = generationSchema("section", "retail", "gallery").schema
    expect(Object.keys(gallery.properties.images.items.properties)).toEqual(expect.arrayContaining(["media_id"]))
    expect(gallery.properties.images.items.properties.url).toBeUndefined()
    const hero = generationSchema("section", "retail", "hero").schema
    expect(new RegExp(hero.properties.cta.properties.href.pattern).test("javascript:alert(1)")).toBe(false)
    expect(new RegExp(hero.properties.cta.properties.href.pattern).test("/products")).toBe(true)
    expect(Object.keys(hero.properties.title.properties)).toEqual(["en"])
    expect(hero.properties.id).toBeUndefined()
    expect(hero.properties.style).toBeUndefined()
  })

  it("schemas reject unknown sections and never offer testimonials or unsupported ones", () => {
    const g = generationSchema("site", "retail")
    const types = g.schema.properties.sections.items.enum
    expect(types).toEqual(g.allowed_sections)
    expect(types).not.toContain("testimonials")
    expect(types).not.toContain("service_list") // the retail theme does not support it
    expect(g.schema.additionalProperties).toBe(false)
    expect(generationSchema("section", "retail", "testimonials").error).toBe("section_type_not_generatable")
    expect(generationSchema("section", "retail").error).toBe("section_type_required")
    expect(generationSchema("section", "retail", "hero").schema.additionalProperties).toBe(false)
  })

  it("mobile-first limits: few sections, short texts, few items (from the theme manifest)", () => {
    const g = generationSchema("site", "retail")
    // The retail manifest's default_sections_max (6) tightens the default of 8.
    expect(g.schema.properties.sections.maxItems).toBe(6)
    expect(g.theme.manifest_version).toBe(1)
    expect(g.limits).toMatchObject({ home_sections_max: 6, banner_max_height_mobile_px: 140 })
    expect(g.schema.properties.announcement.properties.en.maxLength).toBe(90)
    expect(generationSchema("section", "retail", "hero").schema.properties.title.properties.en.maxLength).toBe(60)
    expect(generationSchema("section", "retail", "features").schema.properties.items.maxItems).toBe(4)
    expect(generationSchema("section", "retail", "product_collection").schema.properties.product_ids.maxItems).toBe(8)
    expect(Object.keys(generationSchema("copy", "retail").schema.properties).sort()).toEqual(["announcement", "hero"])
  })

  it("theme manifests (D4) can tighten the limits, never loosen them", () => {
    expect(limitsFor({ limits: { default_sections_max: 4, announcement_max_chars: 200 } })).toMatchObject({ home_sections_max: 4, announcement_max_chars: 90 })
    expect(limitsFor({ limits: { featured_max_products: 20 } }).featured_max_products).toBe(8)
  })

  it("unknown themes give null; generatable sections follow the theme", () => {
    expect(generationSchema("site", "nope")).toBeNull()
    expect(generatableSections(THEMES.find((t) => t.id === "services")!)).toContain("booking_cta")
  })
})

/* ------------------------------------------------------------------ safety */

describe("content safety", () => {
  it.each([
    ["<script>alert(1)</script>", "unsafe_markup"], ["<img src=x onerror=alert(1)>", "unsafe_markup"], ["javascript:alert(1)", "unsafe_url"],
    ["data:text/html;base64,AAA", "unsafe_url"], ["background: url(https://x)", "unsafe_css"], ["{{ shop.secret }}", "unsafe_template"], ["a\u0000b", "unsafe_character"],
  ])("%s is refused (%s)", (text, code) => {
    expect(scanUnsafe({ home: { sections: [{ type: "text", body: { en: text } }] } })).toEqual([{ pointer: "/home/sections/0/body/en", code, message: expect.any(String) }])
  })
  it("ordinary text in both languages passes", () => {
    expect(scanUnsafe({ title: { en: "Coffee < 2 BHD? Data: fresh, 100% Arabica. Visit /products", ar: "قهوة طازجة" } })).toEqual([])
  })
  it("B1: the worst case is linear and bounded (200 KB of '<' and spaces in under 50 ms)", () => {
    const evil = "< ".repeat(100_000)
    let t = Date.now()
    expect(scanUnsafe({ announcement: { en: evil } }).map((x) => x.code)).toEqual(["too_large"])
    expect(Date.now() - t).toBeLessThan(50)
    // Inside the patch limit, a string over 5000 characters is refused before any regex runs.
    t = Date.now()
    expect(scanUnsafe({ a: { en: "< ".repeat(10_000) } }).map((x) => x.code)).toEqual(["too_long"])
    // Many maximal strings that are scanned: still fast.
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, "< ".repeat(2500)]))
    expect(scanUnsafe(many)).toEqual([])
    expect(Date.now() - t).toBeLessThan(50)
  })
  it("bidi overrides and invisible characters are refused; Arabic marks are allowed", () => {
    for (const ch of ["\u202E", "\u2066", "\u200B", "\u200D", "\u2060", "\uFEFF"]) expect(scanUnsafe({ t: `a${ch}b` }).map((x) => x.code)).toEqual(["unsafe_character"])
    expect(scanUnsafe({ t: "مرحبا\u200F 2026 \u200E\u061C" })).toEqual([])
  })
  it("code and prototype keys are refused", () => {
    expect(scanUnsafe(JSON.parse('{"html":"x","__proto__":{"a":1}}')).map((x) => x.code)).toEqual(["forbidden_key", "forbidden_key"])
  })
})

/* ------------------------------------------------------------------ validate_draft */

describe("validate_draft", () => {
  it("a valid AI patch becomes a normalized, editable patch (media id resolved) and writes nothing", async () => {
    const { c, writes } = container()
    const r = await validateDraft(c, "ten_qa", { patch: heroPatch(), assisted_by: "on_device" })
    expect(r.issues).toEqual([])
    expect(r.valid).toBe(true)
    expect((r.normalized_patch as any).home.sections[0]).toMatchObject({ type: "hero", image_url: MEDIA.url })
    expect((r.normalized_patch as any).home.sections[0].image_media_id).toBeUndefined()
    expect(r.warnings.map((w) => w.code)).toContain("missing_translation")
    expect(r.revision_matches).toBe(true)
    expect(writes).toEqual([])
  })

  it("an invalid patch returns JSON-pointer issues, no normalized patch, and writes nothing", async () => {
    const { c, writes } = container()
    const r = await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ type: "marquee", title: { en: "x" } }] } }, assisted_by: "on_device" })
    expect(r.valid).toBe(false)
    expect(r.normalized_patch).toBeNull()
    expect(r.issues[0].pointer).toMatch(/^\/home\/sections\/0/)
    expect(writes).toEqual([])
  })

  it("script-like content is refused before anything else", async () => {
    const { c, website } = container()
    const r = await validateDraft(c, "ten_qa", { patch: { announcement: { en: "<b>Sale</b>" } }, assisted_by: "on_device" })
    expect(r.issues).toEqual([{ pointer: "/announcement/en", code: "unsafe_markup", message: expect.any(String) }])
    expect(website.listMediaAssets).not.toHaveBeenCalled()
  })

  it("images outside the media library are refused; images already on the website keep working", async () => {
    const { c } = container()
    const bad = await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ type: "image_banner", image_url: "https://evil.example/x.jpg" }] } }, assisted_by: "on_device" })
    expect(bad.issues).toEqual([{ pointer: "/home/sections/0/image_url", code: "url_not_in_media_library", message: expect.any(String) }])
    const kept = await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ type: "image_banner", image_url: EXISTING_IMG }] } }, assisted_by: "on_device" })
    expect(kept.valid).toBe(true)
    const unknownMedia = await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ type: "image_banner", image_media_id: "med_01JNOTMINE000000000000000" }] } } })
    expect(unknownMedia.issues.map((i) => i.code)).toEqual(["unknown_media"])
  })

  it("http and script links are refused", async () => {
    const { c } = container()
    const r = await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ type: "cta_band", title: { en: "Shop" }, cta: { label: { en: "Go" }, href: "http://x.example" } }] } } })
    expect(r.valid).toBe(false)
    expect(r.issues[0].pointer).toBe("/home/sections/0/cta/href")
  })

  it("products and categories must be the business's (foreign ids are not confirmed)", async () => {
    const { c } = container()
    const r = await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ type: "product_collection", product_ids: ["prod_mine_1", "prod_other_tenant"], category_id: "pcat_other", limit: 8 }] } }, assisted_by: "on_device" })
    expect(r.issues.map((i) => [i.pointer, i.code])).toEqual(expect.arrayContaining([["/home/sections/0/category_id", "unknown_reference"], ["/home/sections/0/product_ids/1", "unknown_reference"]]))
    expect(r.issues).toHaveLength(2)
  })

  it("theme and module compatibility (what publish enforces) are checked", async () => {
    const { c } = container()
    const r = await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ type: "booking_cta", title: { en: "Book" } }] } } })
    expect(r.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["unsupported_section", "module_inactive"]))
  })

  it("mobile-first limits are advisory warnings for everyone; only never-generated sections are errors", async () => {
    const { c } = container()
    const long = heroPatch("x".repeat(100))
    const ai = await validateDraft(c, "ten_qa", { patch: long, assisted_by: "on_device" })
    expect(ai.valid).toBe(true)
    expect(ai.warnings.map((w) => w.code)).toContain("text_too_long")
    const person = await validateDraft(c, "ten_qa", { patch: long, assisted_by: "manual" })
    expect(person.valid).toBe(true)
    expect(person.warnings.map((w) => w.code)).toContain("text_too_long")
    const t = await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ type: "testimonials", items: [{ quote: { en: "Great" }, author: { en: "A" } }] }] } }, assisted_by: "cloud" })
    expect(t.issues.map((i) => i.code)).toContain("section_not_generatable")
  })

  it("limits never block an AI edit over sections a person or template kept unchanged", async () => {
    const kept = [{ id: "sec_t", type: "features", items: [{ icon: "delivery", title: { en: "Fast" } }], style: { animation: "stagger" } }]
    const person = await validateDraft(container().c, "ten_qa", { patch: { home: { sections: kept } }, assisted_by: "manual" })
    expect(person.valid).toBe(true)
    const sections = (person.normalized_patch as any).home.sections
    const { c } = container({ site: { id: "site_1", tenant_id: "ten_qa", theme_id: "retail", draft: { ...baseDraft(), home: { sections } }, published: null } })
    const added = { type: "text", body: { en: "Hello" }, style: { animation: "rise" } }
    const ok = await validateDraft(c, "ten_qa", { patch: { home: { sections: [...sections, added] } }, assisted_by: "on_device" })
    expect(ok.issues).toEqual([])
    expect(ok.warnings.map((w) => w.code)).toContain("animation_not_allowed")
    const newStagger = await validateDraft(c, "ten_qa", { patch: { home: { sections: [...sections, { ...added, style: { animation: "stagger" } }] } }, assisted_by: "on_device" })
    expect(newStagger.issues).toEqual([])
    expect(newStagger.warnings.map((w) => w.pointer)).toContain("/home/sections/1/style/animation")
    const edited = await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ ...sections[0], items: [{ icon: "delivery", title: { en: "Faster" } }] }] } }, assisted_by: "on_device" })
    expect(edited.issues).toEqual([])
    expect(edited.warnings.map((w) => w.code)).toContain("animation_not_allowed")
  })

  it("AI SEO suggestions keep the merchant's SEO image", async () => {
    const { c } = container()
    const r = await validateDraft(c, "ten_qa", { patch: { seo: { title: { en: "QA Shop" } } }, assisted_by: "on_device" })
    expect(r.normalized_patch).toEqual({ seo: { title: { en: "QA Shop" }, image_url: EXISTING_IMG } })
  })

  it("reports a stale if_revision without failing validation", async () => {
    const { c } = container()
    const r = await validateDraft(c, "ten_qa", { patch: heroPatch(), if_revision: "0000000000000000", assisted_by: "on_device" })
    expect(r.revision_matches).toBe(false)
    expect(r.draft_revision).toBe(draftRevision(baseDraft()))
    expect(r.warnings.map((w) => w.code)).toContain("revision_conflict")
  })

  it("a business without a website yet is validated against its default draft and nothing is created", async () => {
    const { c, writes, website } = container({ noSite: true })
    const r = await validateDraft(c, "ten_qa", { patch: heroPatch(), assisted_by: "on_device" })
    expect(r.valid).toBe(true)
    expect(website.createWebsites).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it("section, campaign overlay and copy targets", async () => {
    const { c } = container()
    const sec = await validateDraft(c, "ten_qa", { target: "section", patch: { type: "features", items: [{ title: { en: "Fast delivery" } }] }, assisted_by: "on_device" })
    expect(sec.valid).toBe(true)
    const ov = await validateDraft(c, "ten_qa", { target: "campaign_overlay", patch: { announcement: { en: "National Day picks" }, banner: { title: { en: "Celebrate" }, image_media_id: MEDIA.id, cta: { label: { en: "Shop" }, href: "/products" } }, featured: { source: "merchant_pick", product_ids: ["prod_mine_2"] }, accent: "#CE1126" }, assisted_by: "on_device" })
    expect(ov.issues).toEqual([])
    expect((ov.normalized_patch as any).banner.image_url).toBe(MEDIA.url)
    const bad = await validateDraft(c, "ten_qa", { target: "campaign_overlay", patch: { accent: "#FFFF66", banner: { title: { en: "x" }, cta: { label: { en: "Go" }, href: "https://elsewhere.example" } } }, assisted_by: "on_device" })
    expect(bad.issues.map((i) => i.pointer)).toEqual(expect.arrayContaining(["/banner/cta/href"]))
    const low = await validateDraft(c, "ten_qa", { target: "campaign_overlay", patch: { accent: "#777777" }, assisted_by: "on_device" })
    expect(low.issues.map((i) => i.code)).toEqual(["contrast_insufficient"])
    const copy = await validateDraft(c, "ten_qa", { target: "copy", patch: { hero: { title: { en: "New arrivals" } }, announcement: { en: "x".repeat(120) } }, assisted_by: "on_device" })
    expect(copy.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["too_big"]))
    expect(copy.warnings.map((i) => i.code)).toEqual(expect.arrayContaining(["text_too_long"]))
    expect((await validateDraft(c, "ten_qa", { target: "copy", patch: { seo_title: { en: "x" } } })).issues[0].code).toBe("unrecognized_keys")
  })

  it("update_draft with assisted_by validates first and saves the normalized patch; invalid AI drafts are refused", async () => {
    const { c } = container()
    const p = await assistedPatch(c, "ten_qa", { patch: heroPatch(), assisted_by: "on_device" })
    expect((p as any).home.sections[0].image_url).toBe(MEDIA.url)
    await expect(assistedPatch(c, "ten_qa", { patch: { announcement: { en: "<script>x</script>" } }, assisted_by: "on_device" })).rejects.toMatchObject({ code: "invalid_input", details: { reason: "draft_validation_failed" } })
    // Security review WS-01: the same validation for EVERY value (or absence) of assisted_by; nothing is skipped by declaring "manual".
    const raw = { announcement: { en: "<b>x</b>" } }
    for (const assisted_by of [undefined, "manual", "template", "cloud"] as const) await expect(assistedPatch(c, "ten_qa", { patch: raw, assisted_by })).rejects.toMatchObject({ code: "invalid_input", details: { reason: "draft_validation_failed" } })
    // A legitimate manual change still passes (and comes back normalized).
    expect(((await assistedPatch(c, "ten_qa", { patch: { announcement: { en: "Open late" } } })) as any).announcement).toEqual({ en: "Open late" })
  })
})

describe("validate_draft: AI boundaries (security review round 1)", () => {
  it("AI-assisted site patches change content and presentation; contact and social belong to the business profile", async () => {
    const { c } = container()
    const ok = await validateDraft(c, "ten_qa", { patch: { branding: baseDraft().branding, announcement: { en: "Hi" } }, assisted_by: "on_device" })
    expect(ok.valid).toBe(true)
    const r = await validateDraft(c, "ten_qa", { patch: { contact: { phone: "+97300000000" }, social: [] }, assisted_by: "on_device" })
    expect(r.issues).toEqual([{ pointer: "/contact", code: "profile_owned_key", message: expect.any(String) }, { pointer: "/social", code: "profile_owned_key", message: expect.any(String) }])
    const other = await validateDraft(c, "ten_qa", { patch: { theme: {} }, assisted_by: "on_device" })
    expect(other.issues.map((i) => i.code)).toEqual(["key_not_allowed"])
    expect((await validateDraft(c, "ten_qa", { patch: { branding: baseDraft().branding }, assisted_by: "manual" })).valid).toBe(true)
  })
  it("AI links: store paths and the business's own domains only", async () => {
    const { c } = container()
    const cta = (href: string) => ({ home: { sections: [{ type: "cta_band", title: { en: "Shop" }, cta: { label: { en: "Go" }, href } }] } })
    expect((await validateDraft(c, "ten_qa", { patch: cta("/products/abaya"), assisted_by: "on_device" })).valid).toBe(true)
    expect((await validateDraft(c, "ten_qa", { patch: cta("https://shop.qa.example/sale"), assisted_by: "on_device" })).valid).toBe(true)
    for (const bad of ["https://evil.example/x", "//evil.example/x", "mailto:a@b.c", "tel:+97300000000", "https://shop.qa.example:8443/x"]) {
      const r = await validateDraft(c, "ten_qa", { patch: cta(bad), assisted_by: "on_device" })
      expect([bad, r.valid]).toEqual([bad, false])
    }
    // People keep today's link rules (https and mailto allowed).
    expect((await validateDraft(c, "ten_qa", { patch: cta("mailto:a@b.c"), assisted_by: "manual" })).valid).toBe(true)
  })
  it("image sizes of a library image are accepted; text mentioning a URL does not whitelist it", async () => {
    const { c } = container({ site: { id: "site_1", tenant_id: "ten_qa", theme_id: "retail", draft: { ...baseDraft(), announcement: { en: "see https://evil.example/x.jpg" } }, published: null } })
    const sized = MEDIA.url.replace(/-o\.jpg$/, "-w480.webp") // a responsive size of a library image
    expect((await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ type: "image_banner", image_url: sized }] } } })).valid).toBe(true)
    const r = await validateDraft(c, "ten_qa", { patch: { home: { sections: [{ type: "image_banner", image_url: "https://evil.example/x.jpg" }] } } })
    expect(r.issues.map((i) => i.code)).toEqual(["url_not_in_media_library"])
  })
  it("API clients are always validated as AI and recorded as cloud, whatever they declare", async () => {
    expect(effectiveAssistedBy({ type: "api_client" }, "manual")).toBe("cloud")
    expect(effectiveAssistedBy({ type: "api_client" }, undefined)).toBe("cloud")
    expect(effectiveAssistedBy({ type: "user" }, "manual")).toBe("manual")
    expect(effectiveAssistedBy({ type: "user" }, undefined)).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ routing */

describe("routing policy", () => {
  const base: RoutingInput = { task: "copy", locale: "en", device_model: "available", cloud_requested: false, trigger: "person", cloud_eligible: false }
  it("deterministic tasks always stay in Core", () => {
    for (const task of ["pricing", "stock", "scheduling", "calculation", "policy", "validation", "recommendation_selection"] as const) {
      expect(routeTask({ ...base, task, cloud_requested: true, cloud_eligible: true })).toMatchObject({ path: "deterministic", method: "core" })
    }
  })
  it("English drafts go on device when the model is available", () => {
    expect(routeTask(base)).toMatchObject({ path: "on_device", method: "apple_foundation_models", uses_cloud_credits: false, fallback: { method: "curated_template" } })
  })
  it("Arabic without cloud eligibility means templates, even when the merchant asks for cloud", () => {
    expect(routeTask({ ...base, locale: "ar", cloud_requested: true, cloud_eligible: false })).toMatchObject({ path: "deterministic", method: "curated_template", reason_code: "arabic_templates_for_real_businesses" })
    // Even a device that claims Arabic support is not used for Arabic.
    expect(routeTask({ ...base, locale: "ar" }).path).toBe("deterministic")
  })
  it("cloud only for a cloud-eligible business (real or test), on a person's request, never from a schedule", () => {
    const eligible = { ...base, device_model: "device_not_eligible" as const, cloud_eligible: true }
    expect(routeTask({ ...eligible, cloud_requested: true })).toMatchObject({ path: "cloud", uses_cloud_credits: true })
    expect(routeTask({ ...eligible, cloud_requested: false }).path).toBe("deterministic")
    expect(routeTask({ ...eligible, cloud_requested: true, trigger: "schedule" })).toMatchObject({ path: "deterministic", reason_code: "scheduled_never_cloud" })
    expect(routeTask({ ...eligible, cloud_requested: true, cloud_eligible: false })).toMatchObject({ path: "deterministic", reason_code: "on_device_device_not_eligible" })
    expect(routeTask({ ...eligible, locale: "ar", cloud_requested: true }).path).toBe("cloud")
  })
  it("is total and deterministic over every task", () => {
    for (const task of ROUTING_TASKS) expect(routeTask({ ...base, task })).toEqual(routeTask({ ...base, task }))
  })
})

/* ------------------------------------------------------------------ telemetry */

describe("on-device usage telemetry", () => {
  const ev = (o: any = {}) => DeviceUsageEvent.parse({ task: "copy", locale: "en", outcome: "validated", latency_ms: 800, model: "available", ...o })
  it("accepts only closed enums and numbers: no text can be stored", () => {
    expect(DeviceUsageEvent.safeParse({ task: "copy", locale: "en", outcome: "validated", latency_ms: 800, model: "available", prompt: "Write my homepage" }).success).toBe(false)
    expect(DeviceUsageEvent.safeParse({ task: "copy", locale: "en", outcome: "Fresh coffee", latency_ms: 800, model: "available" }).success).toBe(false)
    expect(DeviceUsageEvent.safeParse({ task: "copy", locale: "en", outcome: "validated", latency_ms: 800, model: "available", count: 1000 }).success).toBe(false)
  })
  it("aggregates into counters by day and latency bucket, apart from cloud (provider apple_on_device)", async () => {
    const now = new Date("2026-12-05T10:00:00Z")
    const rows = aggregate("ten_qa", [ev(), ev({ latency_ms: 900 }), ev({ latency_ms: 12_000, outcome: "failed" }), ev({ count: 3 })], now)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ tenant_id: "ten_qa", day: "2026-12-05", period: "2026-12", provider: "apple_on_device", latency_bucket: "500ms_1s", count: 5 })
    for (const r of rows) for (const v of Object.values(r)) if (typeof v === "string") expect(v.length).toBeLessThan(40)
    const store = new MemoryDeviceUsageStore()
    await store.add(rows); await store.add(rows)
    const s = summarize("2026-12", await store.rows("2026-12", "ten_qa"))
    expect(s).toMatchObject({ provider: "apple_on_device", total: 12, by_outcome: { validated: 10, failed: 2 }, by_latency: { "500ms_1s": 10, gte_10s: 2 } })
    expect(await store.rows("2026-12", "ten_other")).toEqual([])
  })
  it("token counts and Apple's unavailable reasons are numbers and enums only", async () => {
    const rows = aggregate("ten_qa", [ev({ input_tokens: 900, output_tokens: 300 }), ev({ input_tokens: 100 }), ev({ outcome: "unavailable", model: "apple_intelligence_not_enabled", unavailable_reason: "appleIntelligenceNotEnabled", latency_ms: 0 })], new Date("2026-12-05T10:00:00Z"))
    expect(rows[0]).toMatchObject({ input_tokens_total: 1000, output_tokens_total: 300, unavailable_reason: "none" })
    expect(rows[1]).toMatchObject({ unavailable_reason: "appleIntelligenceNotEnabled" })
    expect(summarize("2026-12", rows)).toMatchObject({ input_tokens: 1000, output_tokens: 300, by_unavailable_reason: { appleIntelligenceNotEnabled: 1 } })
    expect(DeviceUsageEvent.safeParse({ task: "copy", locale: "en", outcome: "failed", latency_ms: 1, model: "unknown", unavailable_reason: "because" }).success).toBe(false)
    expect(DeviceUsageEvent.safeParse({ task: "copy", locale: "en", outcome: "failed", latency_ms: 1, model: "unknown", input_tokens: 999_999 }).success).toBe(false)
  })
  it("latency buckets", () => {
    expect([0, 499, 500, 1999, 4999, 9999, 10_000].map(latencyBucket)).toEqual(["lt_500ms", "lt_500ms", "500ms_1s", "1s_2s", "2s_5s", "5s_10s", "gte_10s"])
  })
})

/* ------------------------------------------------------------------ device tools and registry */

describe("device tools", () => {
  const tenant = { id: "ten_qa", settings: {} }
  const user = (role: any, extra: any = {}) => ({ type: "user" as const, id: "u1", scopes: "*" as const, platformAdmin: false, memberships: { ten_qa: role }, ...extra })
  it("are read-only and never customers, orders, finance or writes", () => {
    for (const n of DEVICE_TOOL_CAPABILITIES) {
      expect(DEVICE_TOOL_FORBIDDEN.test(n)).toBe(false)
      const cap = getCapability(n)
      if (cap) expect(cap.action).toBe("read")
    }
    const { tools } = deviceTools({ actor: user("owner"), tenant, activeModules: new Set(["commerce.physical"]) })
    expect(tools.map((t) => t.capability)).toEqual(expect.arrayContaining(["catalog.products.search", "inventory.levels.list", "delivery.options.list", "tenant.config.get", "website.get"]))
    for (const t of tools) expect(t.invoke.path).toBe(`/sedra/app/invoke/${t.capability}`)
  })
  it("are scoped to the person: no membership, vendor seats and missing scopes withhold tools", () => {
    const none = deviceTools({ actor: user("owner", { memberships: {} }), tenant, activeModules: new Set() })
    expect(none.tools.filter((t) => t.tenant_scoped)).toEqual([])
    const vendor = deviceTools({ actor: user("manager", { vendorScopes: { ten_qa: "ven_1" } }), tenant, activeModules: new Set() })
    expect(vendor.unavailable).toEqual(expect.arrayContaining([{ capability: "delivery.options.list", reason: "vendor_seat" }]))
    const narrow = deviceTools({ actor: user("owner", { scopes: ["catalog:read"] }), tenant, activeModules: new Set() })
    expect(narrow.tools.every((t) => getCapability(t.capability)!.scope === "catalog:read")).toBe(true)
  })
  it("tools of later deliverables (D4, D5) are listed as not available yet until they exist", () => {
    const { unavailable } = deviceTools({ actor: user("owner"), tenant, activeModules: new Set() })
    for (const n of ["calendar.upcoming", "campaigns.get"]) if (!getCapability(n)) expect(unavailable).toEqual(expect.arrayContaining([{ capability: n, reason: "not_available_yet" }]))
  })
  it("capability registration: validate is a manager read; device capabilities are people-only", () => {
    expect(getCapability("website.validate_draft")).toMatchObject({ action: "read", minRole: "manager", tenantScoped: true })
    expect(getCapability("website.generation_schema")).toMatchObject({ action: "read", tenantScoped: false })
    expect(getCapability("ai.device_usage.record")).toMatchObject({ action: "write", minRole: "operator", humanOnly: true, scope: "platform:write", rateBucket: { name: "device_usage", perMinute: 20 } })
    for (const n of ["ai.device_tools.list", "ai.routing_policy", "ai.device_usage.summary"]) expect(getCapability(n)).toMatchObject({ action: "read", humanOnly: true })
  })
})

describe("contrast", () => {
  it("WCAG ratios", () => {
    expect(contrastRatio("#FFFFFF", "#000000")).toBeCloseTo(21, 0)
    expect(contrastRatio("#CE1126", "#FFFFFF")).toBeGreaterThan(4.5)
  })
})

describe("website editing contract (owner decisions 2026-12-02)", () => {
  const ai = "cloud" as const
  it("AI changes branding, navigation and footer in one patch; branding merges one level deep", async () => {
    const { c } = container()
    const r = await validateDraft(c, "ten_qa", { patch: { branding: { colors: { primary: "#0B3D2E" }, radius: "14px", motion: "subtle", header: { style: "light" } }, navigation: { header: [{ label: { en: "Shop" }, href: "/products" }], footer: [] }, footer: { text: { en: "Thank you" } } }, assisted_by: ai })
    expect(r.issues).toEqual([])
    const b = (r.normalized_patch as any).branding
    expect(b.colors).toMatchObject({ primary: "#0B3D2E", accent: "#C9A227", text: "#1D1D1F" })
    expect(b.store_name).toEqual({ en: "QA Shop", ar: "متجر" })
    expect(b).toMatchObject({ radius: "14px", motion: "subtle", header: { style: "light" } })
  })
  it("profile-owned branding keys (name, logo, favicon) cannot be changed by AI; unchanged values are fine", async () => {
    const { c } = container()
    const r = await validateDraft(c, "ten_qa", { patch: { branding: { store_name: { en: "New Name" }, logo_url: "https://x.example/l.png" } }, assisted_by: ai })
    expect(r.issues.map((i) => [i.pointer, i.code])).toEqual([["/branding/store_name", "profile_owned_key"], ["/branding/logo_url", "profile_owned_key"]])
    expect((await validateDraft(c, "ten_qa", { patch: { branding: { store_name: { en: "QA Shop", ar: "متجر" } } }, assisted_by: ai })).valid).toBe(true)
    // People keep editing everything in the draft.
    expect((await validateDraft(c, "ten_qa", { patch: { branding: { ...baseDraft().branding, store_name: { en: "New Name" } }, contact: { phone: "+97300000000" } }, assisted_by: "manual" })).valid).toBe(true)
  })
  it("bad contrast is an error for AI colour changes and a warning for people", async () => {
    const { c } = container()
    const bad = { branding: { colors: { text: "#CCCCCC" } } }
    const r = await validateDraft(c, "ten_qa", { patch: bad, assisted_by: ai })
    expect(r.valid).toBe(false)
    expect(r.issues.map((i) => i.code)).toContain("contrast_insufficient")
    const person = (text: string) => validateDraft(c, "ten_qa", { patch: { branding: { ...baseDraft().branding, colors: { ...baseDraft().branding.colors, text } } }, assisted_by: "manual" })
    const p = await person("#868686")
    expect(p.valid).toBe(true)
    expect(p.warnings.map((w) => w.code)).toContain("contrast_insufficient")
    // Text that cannot be read at all is refused for people too.
    expect((await person("#CCCCCC")).issues.map((i) => i.code)).toContain("contrast_insufficient")
  })
  it("an external navigation link is an error for AI; store paths and own domains pass", async () => {
    const { c } = container()
    const nav = (href: string) => ({ navigation: { header: [{ label: { en: "X" }, href }], footer: [] } })
    expect((await validateDraft(c, "ten_qa", { patch: nav("https://evil.example"), assisted_by: ai })).issues.map((i) => i.code)).toEqual(["link_not_allowed"])
    expect((await validateDraft(c, "ten_qa", { patch: nav("/products"), assisted_by: ai })).valid).toBe(true)
  })
  it("advisory overruns are warnings: more sections than recommended, long announcement, heavy animation", async () => {
    const { c } = container()
    const sections = Array.from({ length: 10 }, (_, i) => ({ type: "text", body: { en: `Block ${i}` }, style: { animation: "zoom" } }))
    const r = await validateDraft(c, "ten_qa", { patch: { home: { sections }, announcement: { en: "x".repeat(150) } }, assisted_by: ai })
    expect(r.issues).toEqual([])
    expect(r.valid).toBe(true)
    expect(r.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(["too_many_items", "text_too_long", "animation_not_allowed"]))
    // The schema maxima stay mandatory.
    const tooBig = await validateDraft(c, "ten_qa", { patch: { announcement: { en: "x".repeat(250) } }, assisted_by: ai })
    expect(tooBig.valid).toBe(false)
  })
  it("every code has exactly one severity and warnings only use warning codes", async () => {
    const { VALIDATION_CODES } = require("../apple-fm/contract")
    const { c } = container()
    const sections = Array.from({ length: 10 }, (_, i) => ({ type: "text", body: { en: `B${i}` } }))
    const r = await validateDraft(c, "ten_qa", { patch: { home: { sections }, branding: { colors: { text: "#CCCCCC" } } }, assisted_by: ai })
    for (const x of r.issues) expect(VALIDATION_CODES[x.code]?.severity).toBe("error")
    for (const x of r.warnings) expect(VALIDATION_CODES[x.code]?.severity).toBe("warning")
  })
})
