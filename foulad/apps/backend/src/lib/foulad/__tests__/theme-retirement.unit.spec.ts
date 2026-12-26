jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(async () => []), scopedProductIds: jest.fn(async () => []), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../capabilities/delivery", () => ({ listOptions: jest.fn(async () => []) }))
jest.mock("../business-modules", () => {
  const over: Record<string, unknown> = { activeModules: async () => new Set(["commerce.physical"]), entitlementsOf: async () => ({ features: { website_publishing: true }, limits: {} }) }
  return new Proxy({}, { get: (_t, k: string) => (k in over ? over[k] : jest.requireActual("../business-modules")[k]), has: () => true })
})
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { WEBSITE_MODULE } from "../../../modules/website"
import { TENANT_MODULE } from "../../../modules/tenant"
import { createPreviewToken, draftRevision, isThemeSelectable, assertThemeSelectable, updateDraft, validateDraft } from "../website"
import { professionalDraft } from "../website-templates"
import { listThemes, getTheme } from "../theme-store"

/**
 * ADR 0020 (one Sedra theme): a website may choose the Sedra theme or keep its current theme; any other theme is
 * refused with details.reason "theme_retired" wherever a theme is set, previewed or applied.
 */
const row: any = { id: "site_1", tenant_id: "ten_a", theme_id: "sedra", theme_version: 1, draft: null, published: null, published_version: null, draft_changed_by: null }
const draft = () => ({
  branding: { store_name: { en: "Shop" }, colors: { primary: "#111111", accent: "#C9A227", background: "#FFFFFF", surface: "#F5F5F7", text: "#1D1D1F", muted: "#6E6E73" }, radius: "8px" },
  home: { sections: [{ id: "sec_a", type: "hero", title: { en: "Hello" } }] }, pages: [], navigation: { header: [], footer: [] }, footer: { show_locations: true },
})
const web = {
  listWebsites: async () => [row],
  updateWebsites: async (d: any) => Object.assign(row, d),
  listThemeFavourites: async () => [],
  listWebsiteSchedules: async () => [],
}
// updateDraft writes the draft as one transaction: a compare-and-swap UPDATE ... RETURNING draft (with theme_id, theme_version when the theme changes), then the draft_changed_by update.
const pg: any = { raw: async (sql: string, args: any[]) => {
  if (/set draft_changed_by = \?/.test(sql)) { row.draft_changed_by = JSON.parse(args[0]); return { rows: [] } }
  row.draft = JSON.parse(args[0])
  if (/returning draft/i.test(sql)) { if (/theme_id = \?/.test(sql)) { row.theme_id = args[1]; row.theme_version = args[2] } return { rows: [{ draft: row.draft }] } }
  return { rows: [] }
}, transaction: async (fn: any) => fn(pg) }
const tenants = { retrieveTenant: async () => ({ id: "ten_a", name: "Shop", industry: "cafe", default_currency_code: "bhd", settings: {} }) }
const product = { listProductCategories: async () => [], listProducts: async () => [] }
const c: any = { resolve: (k: string) => (k === WEBSITE_MODULE ? web : k === TENANT_MODULE ? tenants : k === Modules.PRODUCT ? product : k === ContainerRegistrationKeys.PG_CONNECTION ? pg : k === "logger" ? { warn: jest.fn() } : null) }

const onTheme = (id: string) => { row.theme_id = id; row.theme_version = 1; row.draft = draft(); row.preview_token_hash = null; row.preview_params = null }
const themeRetired = { code: "conflict", details: { reason: "theme_retired" } }
beforeEach(() => onTheme("sedra"))

describe("theme selection rule", () => {
  it("allows sedra and the site's current theme only", () => {
    expect(isThemeSelectable({ theme_id: "classic" }, "sedra")).toBe(true)
    expect(isThemeSelectable({ theme_id: "retail" }, "retail")).toBe(true)
    expect(isThemeSelectable({ theme_id: "sedra" }, "retail")).toBe(false)
    let err: any; try { assertThemeSelectable({ theme_id: "sedra" }, "retail") } catch (e) { err = e }
    expect(err).toMatchObject(themeRetired)
  })
})

describe("update_draft", () => {
  it("refuses switching a sedra site to another theme and leaves the site unchanged", async () => {
    await expect(updateDraft(c, "ten_a", { announcement: { en: "x" } }, "retail")).rejects.toMatchObject(themeRetired)
    expect(row.theme_id).toBe("sedra")
    expect(row.draft.announcement).toBeUndefined()
  })
  it("lets a site already on another theme keep updating its draft with that theme", async () => {
    onTheme("retail")
    const r = await updateDraft(c, "ten_a", { announcement: { en: "Open late" } }, "retail", draftRevision(row.draft))
    expect(r.site.theme_id).toBe("retail")
    expect(row.draft.announcement).toEqual({ en: "Open late" })
  })
  it("lets a site on another theme switch to sedra", async () => {
    onTheme("retail")
    const r = await updateDraft(c, "ten_a", {}, "sedra")
    expect(r.site.theme_id).toBe("sedra")
  })
  it("does not block an update without a theme_id on a legacy-theme site", async () => {
    onTheme("retail")
    await expect(updateDraft(c, "ten_a", { announcement: { en: "ok" } })).resolves.toBeDefined()
  })
})

describe("validate_draft", () => {
  it("reports theme_retired as an issue (no throw) for a retired theme", async () => {
    const v = await validateDraft(c, "ten_a", { patch: { announcement: { en: "x" } }, theme_id: "retail" })
    expect(v.valid).toBe(false)
    expect(v.issues).toEqual([expect.objectContaining({ pointer: "/theme_id", code: "theme_retired" })])
  })
  it("accepts the site's current theme and sedra", async () => {
    onTheme("retail")
    expect((await validateDraft(c, "ten_a", { patch: { announcement: { en: "x" } }, theme_id: "retail" })).issues).toEqual([])
    expect((await validateDraft(c, "ten_a", { patch: { announcement: { en: "x" } }, theme_id: "sedra" })).issues).toEqual([])
  })
})

describe("preview_link", () => {
  it("refuses a preview of another theme on a sedra site", async () => {
    await expect(createPreviewToken(c, "ten_a", { theme_id: "retail" })).rejects.toMatchObject(themeRetired)
    expect(row.preview_token_hash).toBeFalsy()
  })
  it("previews sedra from a legacy site, and a legacy site's own theme", async () => {
    onTheme("retail")
    await expect(createPreviewToken(c, "ten_a", { theme_id: "sedra" })).resolves.toMatchObject({ theme_id: "sedra" })
    await expect(createPreviewToken(c, "ten_a", { theme_id: "retail" })).resolves.toMatchObject({ theme_id: "retail" })
  })
})

describe("apply_template", () => {
  it("refuses a theme switch to another theme on a sedra site", async () => {
    await expect(professionalDraft(c, "ten_a", { theme_id: "retail", mode: "switch" })).rejects.toMatchObject(themeRetired)
  })
  it("allows sedra from a legacy site and the legacy site's own theme", async () => {
    onTheme("retail")
    await expect(professionalDraft(c, "ten_a", { theme_id: "sedra", mode: "switch" })).resolves.toMatchObject({ theme_id: "sedra" })
    await expect(professionalDraft(c, "ten_a", { theme_id: "retail", mode: "switch" })).resolves.toMatchObject({ theme_id: "retail" })
  })
})

describe("themes.list and themes.get", () => {
  it("flag selectable and retired, and still list every theme", async () => {
    const l = await listThemes(c, "ten_a", "usr_1", { limit: 50 })
    expect(l.total).toBe(11)
    for (const t of l.themes) expect(t).toMatchObject({ retired: t.id !== "sedra", selectable: t.id === "sedra" })
    onTheme("retail")
    const l2 = (await listThemes(c, "ten_a", "usr_1", { limit: 50 })).themes
    expect(l2.find((t) => t.id === "retail")).toMatchObject({ retired: true, selectable: true, is_current: true })
    expect(l2.find((t) => t.id === "noir")).toMatchObject({ retired: true, selectable: false })
    expect(l2.find((t) => t.id === "sedra")).toMatchObject({ retired: false, selectable: true })
    expect((await getTheme(c, "ten_a", "usr_1", "noir")).theme).toMatchObject({ retired: true, selectable: false })
  })
})
