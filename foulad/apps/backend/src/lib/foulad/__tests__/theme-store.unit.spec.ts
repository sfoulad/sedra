jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../business-modules", () => {
  // Lazy: the real module is only loaded on first use of another export (avoids an import cycle at mock time).
  const over: Record<string, unknown> = { activeModules: async () => new Set(["commerce.physical"]), entitlementsOf: async () => ({ features: { website_publishing: true }, limits: {} }) }
  return new Proxy({}, { get: (_t, k: string) => (k in over ? over[k] : jest.requireActual("../business-modules")[k]), has: () => true })
})
const site: any = { id: "site_1", tenant_id: "ten_a", theme_id: "retail", theme_version: 1, draft: null, published: null, published_version: 2 }
/** Emulates publish()'s compare-and-swap (the real one is tested below): a changed draft is never published. */
const published: any[] = []
const publishMock = jest.fn(async (_c: any, _t: string, _a: string, _n?: string, _e?: boolean, expected?: { revision: string; theme_id: string }) => {
  const { draftRevision: rev } = jest.requireActual("../website")
  if (expected && (rev(site.draft, site.theme_id) !== expected.revision || site.theme_id !== expected.theme_id)) throw Object.assign(new Error("changed"), { code: "conflict", details: { reason: "snapshot_changed" } })
  published.push(JSON.parse(JSON.stringify(site.draft)))
  return { version: 3, site }
})
jest.mock("../website", () => ({ ...jest.requireActual("../website"), getSite: jest.fn(async () => site), publish: (...a: any[]) => (publishMock as any)(...a) }))
jest.mock("../push", () => ({ notifyUsers: jest.fn(async () => ({ sent: 1 })) }))

import { SiteConfig, draftRevision, THEMES, themeOf } from "../website"
import { manifestOf, starterSections, manifestRender, MANIFESTS } from "../themes"
import { listThemes, getTheme, setFavourite, schedulePublish, cancelSchedule, runDueSchedules, getSchedule, recommendationOf, compatibilityOf, isNew } from "../theme-store"
import { getCapability, listCapabilities } from "../capabilities"
import { appleDecodeSchema } from "./apple-website-schema-decoder"
import { contrast } from "../themes/contrast"
import { WEBSITE_MODULE } from "../../../modules/website"
import { TENANT_MODULE } from "../../../modules/tenant"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/** In-memory website module (favourites and schedules), recording every filter so tests can check tenant scoping. */
function fakeContainer() {
  const favs: any[] = [], schedules: any[] = [], filters: any[] = []
  const match = (row: any, f: any) => Object.entries(f).every(([k, v]: any) => (v && typeof v === "object" && "$lte" in v ? new Date(row[k]) <= v.$lte : row[k] === v))
  let n = 0
  const web = {
    listThemeFavourites: async (f: any) => { filters.push(["fav", f]); return favs.filter((r) => match(r, f)) },
    createThemeFavourites: async (d: any) => { if (favs.some((r) => r.tenant_id === d.tenant_id && r.user_id === d.user_id && r.theme_id === d.theme_id)) throw new Error("unique"); const r = { id: `thfav_${++n}`, ...d }; favs.push(r); return r },
    deleteThemeFavourites: async (id: string) => { const i = favs.findIndex((r) => r.id === id); if (i >= 0) favs.splice(i, 1) },
    listWebsiteSchedules: async (f: any) => { filters.push(["sch", f]); return schedules.filter((r) => match(r, f)).sort((a, b) => b.created_at - a.created_at) },
    createWebsiteSchedules: async (d: any) => { const r = { id: `wsch_${++n}`, created_at: Date.now() + n, ...d }; schedules.push(r); return r },
    updateWebsiteSchedules: async (d: any) => Object.assign(schedules.find((r) => r.id === d.id), d),
  }
  const pg = { raw: async (sql: string, args: any[]) => {
    if (/state = 'failed'/.test(sql)) {
      const [outcome, before] = args
      const rows = schedules.filter((x) => x.state === "publishing" && new Date(x.updated_at ?? 0) < before)
      for (const r of rows) Object.assign(r, { state: "failed", outcome: JSON.parse(outcome) })
      return { rows: rows.map((r) => ({ id: r.id, tenant_id: r.tenant_id })) }
    }
    const [to, id, from] = args
    const r = schedules.find((x) => x.id === id && x.state === from); if (r) Object.assign(r, { state: to, updated_at: new Date() }); return { rows: r ? [{ id }] : [] }
  } }
  const tenants = { retrieveTenant: async () => ({ id: "ten_a", industry: "grocery" }), listTenantMembers: async () => [{ actor_id: "usr_owner" }] }
  const c = { resolve: (k: string) => (k === WEBSITE_MODULE ? web : k === TENANT_MODULE ? tenants : k === ContainerRegistrationKeys.PG_CONNECTION ? pg : k === "logger" ? console : null) }
  return { c, favs, schedules, filters }
}
const draft = () => SiteConfig.parse({ branding: { store_name: { en: "Shop" }, colors: { primary: "#111111", accent: "#C9A227", background: "#FFFFFF", surface: "#F5F5F7", text: "#1D1D1F", muted: "#6E6E73" } }, home: { sections: [{ type: "hero", title: { en: "Hi" } }, { type: "product_collection", limit: 8 }] } })

beforeEach(() => { site.draft = draft(); site.theme_id = "retail"; publishMock.mockClear(); published.length = 0; require("../push").notifyUsers.mockClear() })

describe("Theme Store manifests: Essential, Editorial and Market", () => {
  it("are in THEMES (and website.schema) after the seven legacy themes, which keep their order", () => {
    expect(THEMES.map((t) => t.id)).toEqual(["retail", "services", "salon", "boutique", "cafe", "noir", "hybrid", "essential", "editorial", "market", "sedra"])
    for (const id of ["essential", "editorial", "market"]) expect(themeOf(id)).toMatchObject({ id, version: 1, modules: ["commerce.physical"] })
  })
  it("website.schema lists all eleven themes and still decodes under the Apple Builds 12-15 contract", async () => {
    const out: any = await getCapability("website.schema")!.handler({} as any, { part: "all" } as any)
    const decoded = appleDecodeSchema(out)
    expect(decoded.themes.map((t) => t.id)).toEqual(THEMES.map((t) => t.id))
    const market = out.themes.find((t: any) => t.id === "market")
    expect(market).toMatchObject({ manifest_version: 1, tags: { collections: expect.arrayContaining(["new_releases"]) }, limits: { home_sections_max: 30 } })
    expect(Number.isInteger(market.version)).toBe(true)
    expect(out.fonts.latin).toEqual(expect.arrayContaining(["Instrument Sans", "Fraunces", "Readex Pro"]))
  })
  it("are visibly different: no two share layout, palette, type and variants", () => {
    const [a, b, c] = ["essential", "editorial", "market"].map((id) => manifestOf(id)!)
    for (const [x, y] of [[a, b], [a, c], [b, c]]) {
      expect(x.defaults.colors).not.toEqual(y.defaults.colors)
      expect(x.defaults.font_latin + x.defaults.heading_font).not.toBe(y.defaults.font_latin + y.defaults.heading_font)
      expect(Object.values(x.variants).filter((v, i) => v === Object.values(y.variants)[i] && v !== "slim").length).toBeLessThanOrEqual(2)
    }
  })
  it("default palettes pass AA for body text, muted text and text on the primary colour", () => {
    for (const id of ["essential", "editorial", "market"]) {
      const k = manifestOf(id)!.defaults.colors
      expect(contrast(k.text, k.background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(k.muted, k.background)).toBeGreaterThanOrEqual(4.5)
      expect(Math.max(contrast("#ffffff", k.primary), contrast("#111111", k.primary))).toBeGreaterThanOrEqual(4.5)
    }
  })
  it("the store payload's render subset carries variants and limits only", () => {
    const r: any = manifestRender(manifestOf("editorial")!)
    expect(Object.keys(r).sort()).toEqual(["fonts", "limits", "min_storefront_variants", "variants", "version"])
    expect(r.fonts.heading_arabic).toBe("Noto Naskh Arabic")
  })
  it("tags only name catalogue collections", () => {
    const ids = new Set(require("../themes/catalogue.json").collections.map((x: any) => x.id))
    for (const m of MANIFESTS) for (const t of m.tags.collections) expect(ids.has(t)).toBe(true)
  })
})

describe("starter sections are built from real data only", () => {
  const facts = { name: { en: "QA Shop" }, productCount: 12, categories: [{ id: "pcat_1", name: { en: "Tea", ar: "شاي" } }, { id: "pcat_2", name: { en: "Cups" } }], images: [{ url: "https://media.sedra.one/a.jpg", alt: { en: "A" } }, { url: "https://media.sedra.one/b.jpg", alt: { en: "B" } }], features: [{ icon: "delivery", title: { en: "Home delivery" } }], reservations: false, story: { en: "Since 1990." } }
  it("Essential puts products first, then facts, categories and contact (4)", () => {
    expect(starterSections(manifestOf("essential")!, facts).map((s) => s.type)).toEqual(["product_collection", "features", "category_grid", "contact"])
  })
  it("Editorial uses a real product photo for its 4:5 hero and the merchant's own words for the story", () => {
    const s = starterSections(manifestOf("editorial")!, facts)
    expect(s.map((x) => x.type)).toEqual(["hero", "product_collection", "split", "category_grid", "contact"])
    expect(s[0]).toMatchObject({ image_url: "https://media.sedra.one/a.jpg", layout: "split", title: { en: "QA Shop" } })
    expect(s[2]).toMatchObject({ image_url: "https://media.sedra.one/b.jpg", text: { en: "Since 1990." } })
    for (const x of s) expect(SiteConfig.shape.home.shape.sections.element.safeParse(x).success).toBe(true)
  })
  it("Market: chips, two product lists (featured, then the first category), facts, contact", () => {
    const s = starterSections(manifestOf("market")!, facts)
    expect(s.map((x) => x.type)).toEqual(["category_grid", "product_collection", "product_collection", "features", "contact"])
    expect(s[2]).toMatchObject({ category_id: "pcat_1", title: { en: "Tea", ar: "شاي" } })
  })
  it("leaves out what the business does not have; never publishes starter placeholders", () => {
    const bare = { ...facts, productCount: 0, categories: [], images: [], features: [], story: undefined }
    const s = starterSections(manifestOf("editorial")!, bare)
    expect(s.map((x) => x.type)).toEqual(["hero", "contact"])
    expect(JSON.stringify(s)).not.toContain("placeholder")
    expect(s[0].image_url).toBeUndefined()
    expect(starterSections(manifestOf("essential")!, bare).map((x) => x.type)).toEqual(["contact"])
  })
})

describe("catalogue", () => {
  it("pages with a cursor and filters by collection, industry, modules and favourites", async () => {
    const { c } = fakeContainer()
    const p1 = await listThemes(c, "ten_a", "usr_1", { limit: 4 })
    expect(p1.themes).toHaveLength(4)
    expect(p1.total).toBe(11)
    const p2 = await listThemes(c, "ten_a", "usr_1", { limit: 4, cursor: p1.next_cursor! })
    const p3 = await listThemes(c, "ten_a", "usr_1", { limit: 4, cursor: p2.next_cursor! })
    // The Sedra default is listed first; the rest keep the catalogue order.
    expect([...p1.themes, ...p2.themes, ...p3.themes].map((t) => t.id)).toEqual(["sedra", ...THEMES.map((t) => t.id).filter((id) => id !== "sedra")])
    expect(p1.themes[0]).toMatchObject({ id: "sedra", is_default: true })
    expect(p3.next_cursor).toBeNull()
    expect((await listThemes(c, "ten_a", "usr_1", { collection: "market" })).themes.map((t) => t.id)).toEqual(["market"])
    expect((await listThemes(c, "ten_a", "usr_1", { industry: "grocery" })).themes.map((t) => t.id)).toEqual(expect.arrayContaining(["market", "cafe", "sedra"]))
    // Only commerce.physical is active: reservation themes drop out with modules=all.
    const fit = (await listThemes(c, "ten_a", "usr_1", { modules: "all", limit: 50 })).themes.map((t) => t.id)
    expect(fit).not.toContain("services")
    expect(fit).not.toContain("hybrid")
    expect(fit).toContain("market")
    await expect(listThemes(c, "ten_a", "usr_1", { collection: "nope" })).rejects.toMatchObject({ code: "invalid_input" })
    await expect(listThemes(c, "ten_a", "usr_1", { cursor: "bad!" })).rejects.toMatchObject({ code: "invalid_input" })
  })
  it("marks recommended deterministically, new releases, and compatibility with the draft", async () => {
    const { c } = fakeContainer()
    const t = (await listThemes(c, "ten_a", "usr_1", { limit: 50 })).themes
    const market = t.find((x) => x.id === "market")!
    expect(market).toMatchObject({ recommended: true, reason_code: "industry_match", is_current: false })
    expect(t.find((x) => x.id === "noir")).toMatchObject({ recommended: false, reason_code: null })
    expect(t.find((x) => x.id === "retail")!.is_current).toBe(true)
    expect(t.find((x) => x.id === "services")!.compatibility).toEqual({ unsupported_sections: ["product_collection"], missing_modules: ["reservations"] })
    expect(isNew(manifestOf("market")!, new Date("2026-12-10T00:00:00Z"))).toBe(true)
    expect(isNew(manifestOf("market")!, new Date("2027-03-01T00:00:00Z"))).toBe(false)
    expect(isNew(manifestOf("retail")!, new Date("2027-03-01T00:00:00Z"))).toBe(false)
    expect(isNew(manifestOf("retail")!, new Date("2026-12-01T00:00:00Z"))).toBe(false)
    expect((await listThemes(c, "ten_a", "usr_1", { collection: "new_releases" })).themes.map((x) => x.id).sort()).toEqual(["editorial", "essential", "market", "sedra"])
    expect(recommendationOf(manifestOf("market")!, null, new Set(["commerce.physical"])).recommended).toBe(false)
    expect(compatibilityOf(manifestOf("essential")!, { home: { sections: [{ type: "booking_cta" }] } }, new Set()).unsupported_sections).toEqual(["booking_cta"])
  })
  it("gets one theme with versions; unknown themes are not found", async () => {
    const { c } = fakeContainer()
    const r = await getTheme(c, "ten_a", "usr_1", "editorial")
    expect(r.theme).toMatchObject({ id: "editorial", versions: [{ version: 1 }], update_available: false, starter_sections: ["hero", "product_collection", "split", "category_grid", "contact"] })
    await expect(getTheme(c, "ten_a", "usr_1", "nope")).rejects.toMatchObject({ code: "not_found" })
    await expect(getTheme(c, "ten_a", "usr_1", "editorial", 9)).rejects.toMatchObject({ code: "not_found" })
  })
})

describe("favourites", () => {
  it("are idempotent, per person and per business", async () => {
    const { c, favs, filters } = fakeContainer()
    await setFavourite(c, "ten_a", "usr_1", "market", true)
    await setFavourite(c, "ten_a", "usr_1", "market", true)
    expect(favs).toHaveLength(1)
    await setFavourite(c, "ten_b", "usr_1", "market", true)
    expect((await listThemes(c, "ten_a", "usr_1", { favourites: true })).themes.map((t) => t.id)).toEqual(["market"])
    expect((await listThemes(c, "ten_a", "usr_2", { favourites: true })).themes).toEqual([])
    await setFavourite(c, "ten_a", "usr_1", "market", false)
    await setFavourite(c, "ten_a", "usr_1", "market", false)
    expect(favs.filter((f) => f.tenant_id === "ten_a")).toHaveLength(0)
    expect(favs.filter((f) => f.tenant_id === "ten_b")).toHaveLength(1)
    expect(filters.filter(([k]) => k === "fav").every(([, f]) => typeof f.tenant_id === "string")).toBe(true)
    await expect(setFavourite(c, "ten_a", "usr_1", "nope", true)).rejects.toMatchObject({ code: "not_found" })
  })
})

describe("scheduled publish (theme switch at a set time)", () => {
  const now = new Date("2026-12-08T10:00:00Z")
  const at = "2026-12-09T06:00:00Z"
  it("refuses a time too soon or too far, a stale revision and a second schedule", async () => {
    const { c } = fakeContainer()
    const rev = draftRevision(site.draft, site.theme_id)
    await expect(schedulePublish(c, "ten_a", "user:u", { run_at: "2026-12-08T10:01:00Z", if_revision: rev }, now)).rejects.toMatchObject({ details: { reason: "run_at_too_soon" } })
    await expect(schedulePublish(c, "ten_a", "user:u", { run_at: "2027-06-01T00:00:00Z", if_revision: rev }, now)).rejects.toMatchObject({ details: { reason: "run_at_too_far" } })
    await expect(schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: "0000" }, now)).rejects.toMatchObject({ details: { reason: "revision_conflict" } })
    await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: rev }, now)
    await expect(schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: rev }, now)).rejects.toMatchObject({ details: { reason: "schedule_exists" } })
  })
  it("a retry with the same idempotency key returns the same schedule; a different request with it is refused", async () => {
    const { c, schedules } = fakeContainer()
    const rev = draftRevision(site.draft, site.theme_id)
    const a = await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: rev, idempotency_key: "k1" }, now)
    const b: any = await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: rev, idempotency_key: "k1" }, now)
    expect(b).toMatchObject({ replayed: true, schedule: { id: a.schedule!.id } })
    expect(schedules).toHaveLength(1)
    await expect(schedulePublish(c, "ten_a", "user:u", { run_at: "2026-12-10T06:00:00Z", if_revision: rev, idempotency_key: "k1" }, now)).rejects.toMatchObject({ code: "idempotency_conflict" })
  })
  it("refuses a draft that could not be published", async () => {
    const { c } = fakeContainer()
    site.draft = SiteConfig.parse({ ...draft(), home: { sections: [{ type: "service_list" }] } })
    await expect(schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: draftRevision(site.draft, site.theme_id) }, now)).rejects.toMatchObject({ details: { reason: "draft_incompatible" } })
  })
  it("publishes the approved snapshot on time as an ordinary version", async () => {
    const { c, schedules } = fakeContainer()
    const r = await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: draftRevision(site.draft, site.theme_id), note: "Market for the weekend" }, now)
    expect(r.schedule).toMatchObject({ state: "scheduled", theme_id: "retail", snapshot_matches_draft: true })
    expect(await runDueSchedules(c, new Date("2026-12-09T05:59:00Z"))).toEqual({ published: 0, void: 0, failed: 0, stuck: 0 })
    expect(await runDueSchedules(c, new Date("2026-12-09T06:00:30Z"))).toEqual({ published: 1, void: 0, failed: 0, stuck: 0 })
    expect(publishMock).toHaveBeenCalledWith(c, "ten_a", `schedule:${schedules[0].id}`, "Market for the weekend", true, { revision: schedules[0].draft_revision, theme_id: "retail" })
    expect(schedules[0]).toMatchObject({ state: "published", published_version: 3 })
    expect(await runDueSchedules(c, new Date("2026-12-09T06:05:00Z"))).toEqual({ published: 0, void: 0, failed: 0, stuck: 0 })
  })
  it("any edit after scheduling voids it: nothing is published and the team is told", async () => {
    const { c, schedules } = fakeContainer()
    await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: draftRevision(site.draft, site.theme_id) }, now)
    site.draft = SiteConfig.parse({ ...draft(), announcement: { en: "edited" } })
    expect((await getSchedule(c, "ten_a")).schedule).toMatchObject({ snapshot_matches_draft: false })
    expect(await runDueSchedules(c, new Date("2026-12-09T06:01:00Z"))).toEqual({ published: 0, void: 1, failed: 0, stuck: 0 })
    expect(published).toEqual([])
    expect(schedules[0]).toMatchObject({ state: "void", outcome: { reason: "snapshot_changed" } })
    const { notifyUsers } = require("../push")
    expect(notifyUsers).toHaveBeenCalledWith(c, ["usr_owner"], expect.objectContaining({ data: expect.objectContaining({ type: "website_schedule", reason: "snapshot_changed" }) }))
  })
  it("a theme switched in the draft after scheduling also voids it", async () => {
    const { c } = fakeContainer()
    await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: draftRevision(site.draft, site.theme_id) }, now)
    site.theme_id = "market"
    expect((await runDueSchedules(c, new Date("2026-12-09T06:01:00Z"))).void).toBe(1)
  })
  it("a failed publish is recorded and reported; cancel works once and only before it runs", async () => {
    const { c, schedules } = fakeContainer()
    await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: draftRevision(site.draft, site.theme_id) }, now)
    publishMock.mockRejectedValueOnce(Object.assign(new Error("plan"), { code: "forbidden", details: { feature: "website_publishing" } }))
    expect((await runDueSchedules(c, new Date("2026-12-09T06:01:00Z"))).failed).toBe(1)
    expect(schedules[0].state).toBe("failed")
    await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: draftRevision(site.draft, site.theme_id) }, now)
    expect((await cancelSchedule(c, "ten_a", "user:u")).schedule).toMatchObject({ state: "cancelled" })
    await expect(cancelSchedule(c, "ten_a", "user:u")).rejects.toMatchObject({ details: { reason: "no_schedule" } })
    expect(await runDueSchedules(c, new Date("2026-12-09T06:05:00Z"))).toEqual({ published: 0, void: 0, failed: 0, stuck: 0 })
  })
  it("B1: an edit that lands between the claim and the publish voids the schedule; nothing is published", async () => {
    const { c, schedules } = fakeContainer()
    await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: draftRevision(site.draft, site.theme_id) }, now)
    // The edit lands after the job claimed the row and before publish() reads the draft.
    const real = publishMock.getMockImplementation()!
    publishMock.mockImplementationOnce(async (...a: any[]) => { site.draft = SiteConfig.parse({ ...draft(), announcement: { en: "late edit" } }); return (real as any)(...a) })
    expect(await runDueSchedules(c, new Date("2026-12-09T06:01:00Z"))).toEqual({ published: 0, void: 1, failed: 0, stuck: 0 })
    expect(published).toEqual([])
    expect(schedules[0]).toMatchObject({ state: "void", outcome: { reason: "snapshot_changed" } })
  })
  it("the real publish() refuses a draft that is not the approved snapshot, before writing anything", async () => {
    const { publish: realPublish } = jest.requireActual("../website")
    const writes: string[] = []
    const web = { listWebsites: async () => [{ ...site, draft: SiteConfig.parse({ ...draft(), announcement: { en: "edited" } }) }], createWebsiteVersions: async () => writes.push("version"), updateWebsites: async () => writes.push("site") }
    const c = { resolve: (k: string) => (k === WEBSITE_MODULE ? web : k === ContainerRegistrationKeys.PG_CONNECTION ? { raw: async () => writes.push("raw") } : null) }
    await expect(realPublish(c, "ten_a", "schedule:x", "n", false, { revision: draftRevision(site.draft, site.theme_id), theme_id: "retail" })).rejects.toMatchObject({ code: "conflict", details: { reason: "snapshot_changed" } })
    await expect(realPublish(c, "ten_a", "schedule:x", "n", false, { revision: "whatever", theme_id: "market" })).rejects.toMatchObject({ details: { reason: "snapshot_changed" } })
    expect(writes).toEqual([])
  })
  it("N6: editing the draft voids the schedule at once and tells the team", async () => {
    const { c, schedules } = fakeContainer()
    const { voidStaleSchedule } = require("../theme-store")
    await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: draftRevision(site.draft, site.theme_id) }, now)
    await voidStaleSchedule(c, { ...site })
    expect(schedules[0].state).toBe("scheduled")
    await voidStaleSchedule(c, { ...site, draft: SiteConfig.parse({ ...draft(), announcement: { en: "edited" } }) })
    expect(schedules[0]).toMatchObject({ state: "void", outcome: { reason: "snapshot_changed" } })
    expect(require("../push").notifyUsers).toHaveBeenCalledWith(c, ["usr_owner"], expect.objectContaining({ data: expect.objectContaining({ type: "website_schedule", reason: "snapshot_changed" }) }))
  })
  it("a run interrupted in publishing is failed after 10 minutes and reported", async () => {
    const { c, schedules } = fakeContainer()
    await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: draftRevision(site.draft, site.theme_id) }, now)
    Object.assign(schedules[0], { state: "publishing", updated_at: new Date("2026-12-09T06:00:00Z") })
    expect((await runDueSchedules(c, new Date("2026-12-09T06:05:00Z"))).stuck).toBe(0)
    expect((await runDueSchedules(c, new Date("2026-12-09T06:11:00Z"))).stuck).toBe(1)
    expect(schedules[0]).toMatchObject({ state: "failed", outcome: { reason: "publish_interrupted" } })
  })
  it("schedules of another business are never read or cancelled", async () => {
    const { c, filters } = fakeContainer()
    await schedulePublish(c, "ten_a", "user:u", { run_at: at, if_revision: draftRevision(site.draft, site.theme_id) }, now)
    await expect(cancelSchedule(c, "ten_b", "user:x")).rejects.toMatchObject({ details: { reason: "no_schedule" } })
    expect((await getSchedule(c, "ten_b")).schedule).toBeNull()
    expect(filters.filter(([k, f]) => k === "sch" && !("run_at" in f)).every(([, f]) => typeof f.tenant_id === "string" || typeof f.id === "string")).toBe(true)
  })
})

describe("capabilities", () => {
  const caps = new Map(listCapabilities().map((x) => [x.name, x]))
  it("are tenant scoped with the right roles; scheduling is an approval for AI; favourites are people only", () => {
    for (const n of ["website.themes.list", "website.themes.get", "website.themes.favourite", "website.schedule.get", "website.schedule_publish", "website.schedule.cancel"]) expect(caps.get(n)?.tenantScoped).toBe(true)
    expect(caps.get("website.themes.list")!.minRole).toBe("viewer")
    expect(caps.get("website.schedule_publish")).toMatchObject({ action: "sensitive", minRole: "manager" })
    expect(typeof caps.get("website.schedule_publish")!.preview).toBe("function")
    expect(caps.get("website.themes.favourite")!.humanOnly).toBe(true)
    expect(caps.get("website.preview_link")!.input.safeParse({ theme_id: "market" }).success).toBe(true)
    expect(caps.get("website.preview_link")!.input.safeParse({}).success).toBe(true)
  })
})
