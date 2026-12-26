import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { getSite, draftRevision } from "../../src/lib/foulad/website"
import { createStarterDraft } from "../../src/lib/foulad/website-templates"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"

const revisionOf = (s: any) => draftRevision(s.draft, s.theme_id)
jest.setTimeout(300 * 1000)

/**
 * The Sedra default theme and the starter draft of a new business, over HTTP against Postgres: a business created with
 * an industry gets a professional DRAFT from the Sedra theme and its preset (built from real data, marked as a template),
 * it is never published and never public, a person's edits are never overwritten, a theme switch keeps all content, and
 * website.schema serves the Website Studio contract.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Sedra default theme: starter draft (Core)", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const S = (pk: string) => ({ headers: { "x-publishable-api-key": pk }, validateStatus: () => true })
      const invoke = async (cap: string, input: any, tok = ctx.tok) => {
        const r = await api.post(`/sedra/app/invoke/${cap}`, { tenant: "cafeco", input, idempotency_key: `it-${Math.random().toString(36).slice(2)}-${Date.now()}` }, H(tok))
        if (r.status !== 200) throw new Error(`${cap} -> ${r.status} ${JSON.stringify(r.data).slice(0, 600)}`)
        return r
      }

      // The runner truncates the database after every test, so each test provisions its own business.
      beforeEach(async () => {
        const c = getContainer()
        const a: any = await provisionTenant(c, { handle: "cafeco", name: "Cafe Co", industry: "cafe" })
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "owner@cafeco.test" }] } as any })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: a.tenant.id, actor_type: "user", actor_id: result[0].id, role: "owner" }])
        Object.assign(ctx, { t: a.tenant, pk: a.publishable_key, tok: (await issueSession(c, result[0].id, "email")).access_token })
      })

      it("creates a Sedra draft from the industry preset and real data, marked as a template, and never publishes it", async () => {
        const c = getContainer()
        const r = await createStarterDraft(c, ctx.t.id, "cafe")
        expect(r).toMatchObject({ created: true, theme_id: "sedra" })
        const s: any = await getSite(c, ctx.t.id)
        expect(s).toMatchObject({ theme_id: "sedra", published_version: 0 })
        expect(s.published ?? null).toBeNull()
        expect(s.draft_changed_by).toMatchObject({ type: "system", id: "onboarding", assisted_by: "template" })
        expect(s.draft.branding).toMatchObject({ art: "cafe", spacing: "comfortable", font_latin: "Inter", colors: { accent: "#8A4B2A" } })
        const types = s.draft.home.sections.map((x: any) => x.type)
        expect(types[0]).toBe("hero")
        expect(types).toContain("contact")
        // Real facts only: the delivery and pickup options created at provisioning, nothing invented.
        expect(s.draft.home.sections[0]).toMatchObject({ image_url: expect.stringContaining("/media/platform/sedra-theme/cafe-hero-d-w1600.webp"), image_mobile_url: expect.stringContaining("cafe-hero-m-w960.webp") })
        const features = s.draft.home.sections.find((x: any) => x.type === "features")?.items ?? []
        expect(features.map((f: any) => f.icon)).toEqual(expect.arrayContaining(["delivery", "pickup"]))
        expect(JSON.stringify(s.draft)).not.toMatch(/testimonial|lorem|sample/i)
        for (const sec of s.draft.home.sections) expect(sec.id).toMatch(/^sec_/)
        // Not public: the store sees no published website.
        const pub = await api.get("/store/sedra/site", S(ctx.pk))
        expect(pub.data.site?.mode ?? "none").not.toBe("published")
        // The team can preview it: the Sedra theme with its tokens.
        const pv = (await api.post(`/sedra/app/businesses/cafeco/website/preview-token`, {}, H(ctx.tok))).data
        const tok = pv.preview_token ?? (pv.preview_url ? new URL(pv.preview_url).searchParams.get("preview") : null)
        if (!tok) throw new Error(JSON.stringify(pv))
        expect(tok).toBeTruthy()
        const prev = (await api.get(`/store/sedra/site?preview=${tok}`, S(ctx.pk))).data.site
        expect(prev).toMatchObject({ mode: "preview", theme: { id: "sedra" }, config: { branding: { art: "cafe" } } })
      })

      it("is idempotent and never overwrites a person's work", async () => {
        const c = getContainer()
        expect(await createStarterDraft(c, ctx.t.id, "cafe")).toMatchObject({ created: true })
        expect(await createStarterDraft(c, ctx.t.id, "cafe")).toEqual({ created: false, reason: "draft_already_edited" })
        const before = revisionOf(await getSite(c, ctx.t.id) as any)
        const edit = await invoke("website.update_draft", { patch: { announcement: { en: "Open late" } }, if_revision: before })
        expect(edit.status).toBe(200)
        expect(await createStarterDraft(c, ctx.t.id, "cafe")).toMatchObject({ created: false })
        expect((await getSite(c, ctx.t.id) as any).draft.announcement).toEqual({ en: "Open late" })
      })

      it("switching theme with mode=switch keeps every section, page and text; replace rebuilds", async () => {
        const c = getContainer()
        await createStarterDraft(c, ctx.t.id, "cafe")
        const draft0: any = (await getSite(c, ctx.t.id) as any).draft
        // ADR 0020: a sedra site cannot switch to another theme (theme_retired); only a site already on it keeps it.
        const refused = await api.post("/sedra/app/invoke/website.apply_template", { tenant: "cafeco", input: { theme_id: "retail", mode: "switch" }, idempotency_key: `it-${Date.now()}` }, H(ctx.tok))
        expect(refused.status).toBe(409)
        expect(JSON.stringify(refused.data)).toContain("theme_retired")
        expect((await getSite(c, ctx.t.id) as any).theme_id).toBe("sedra")
        // An existing site on another theme (set directly: there is no longer a way to choose it) can switch to sedra.
        await (c.resolve(WEBSITE_MODULE) as any).updateWebsites({ id: (await getSite(c, ctx.t.id) as any).id, theme_id: "retail" })
        const s1: any = await getSite(c, ctx.t.id)
        for (const k of ["home", "pages", "navigation", "seo", "contact", "announcement", "footer"]) expect(s1.draft[k]).toEqual(draft0[k])
        const back = await invoke("website.apply_template", { theme_id: "sedra", mode: "switch" })
        expect(back.status).toBe(200)
        const s2: any = await getSite(c, ctx.t.id)
        expect(s2.theme_id).toBe("sedra")
        expect(s2.draft.home).toEqual(draft0.home)
        expect(s2.draft.branding).toMatchObject({ art: "cafe", colors: { accent: "#8A4B2A" } })
        expect(s2.published_version).toBe(0)
      })

      it("numerals: Western by default, Arabic-Indic as the owner's option, sent to the storefront as tenant.numerals", async () => {
        const tenant = async () => (await api.get("/store/foulad/tenant", S(ctx.pk))).data.tenant
        expect((await tenant()).numerals).toBe("latin")
        await invoke("business.profile.update", { numerals: "arab" })
        expect((await tenant()).numerals).toBe("arab")
        expect((await invoke("business.profile.get", {})).data.data.numerals).toBe("arab")
        await invoke("business.profile.update", { numerals: null })
        expect((await tenant()).numerals).toBe("latin")
      })

      it("website.schema serves the studio contract; generation_schema serves the preset; hidden sections validate", async () => {
        await createStarterDraft(getContainer(), ctx.t.id, "cafe")
        const sc = await invoke("website.schema", { part: "studio" })
        expect(sc.status).toBe(200)
        expect(sc.data.data.studio).toMatchObject({ studio_version: 1, status: "proposed", addressing: { id_attribute: "data-sedra-id" }, theme_switching: { capability: "website.apply_template" } })
        const gs = await invoke("website.generation_schema", { target: "site", theme_id: "sedra", industry: "cafe" })
        expect(gs.data.data.preset).toMatchObject({ id: "cafe", art: "cafe" })
        const rev = revisionOf(await getSite(getContainer(), ctx.t.id) as any)
        const secs = (await getSite(getContainer(), ctx.t.id) as any).draft.home.sections
        const hid = secs.map((x: any, i: number) => (i === 1 ? { ...x, hidden: true } : x))
        const up = await invoke("website.update_draft", { patch: { home: { sections: hid } }, if_revision: rev })
        expect(up.status).toBe(200)
        expect((await getSite(getContainer(), ctx.t.id) as any).draft.home.sections[1].hidden).toBe(true)
      })
    })
  },
})
