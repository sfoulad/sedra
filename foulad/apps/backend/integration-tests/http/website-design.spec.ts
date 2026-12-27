import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { getSite } from "../../src/lib/foulad/website"
import { createStarterDraft } from "../../src/lib/foulad/website-templates"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(300 * 1000)

/** website.design.get / website.design.update over HTTP against Postgres. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("website design controls (draft only)", () => {
      const ctx: Record<string, any> = {}
      const invoke = (cap: string, input: any = {}) => api.post(`/sedra/app/invoke/${cap}`, { tenant: "qa-design", input, idempotency_key: `it-${Math.random().toString(36).slice(2)}-${Date.now()}` }, { headers: { authorization: `Bearer ${ctx.tok}` }, validateStatus: () => true })
      const site = async () => (await getSite(getContainer(), ctx.id)) as any
      const revision = async () => {
        const r = await invoke("website.design.get")
        if (r.status !== 200) throw new Error(JSON.stringify(r.data))
        return (r.data.data ?? r.data.result ?? r.data).draft_revision as string
      }

      it("changes only the design, keeps content, refuses stale and unreadable changes, and never publishes", async () => {
        const c = getContainer()
        const a: any = await provisionTenant(c, { handle: "qa-design", name: "Design Co", industry: "cafe" })
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "owner@qa-design.test" }] } as any })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: a.tenant.id, actor_type: "user", actor_id: result[0].id, role: "owner" }])
        Object.assign(ctx, { id: a.tenant.id, tok: (await issueSession(c, result[0].id, "email")).access_token })
        await createStarterDraft(c, ctx.id, "cafe")
        const before = await site()
        // Off by default: refused until the synthetic business is listed.
        delete process.env.WEBSITE_STUDIO_QA_BUSINESSES
        expect((await invoke("website.design.get")).status).toBe(403)
        process.env.WEBSITE_STUDIO_QA_BUSINESSES = "qa-design"
        const first = await revision()

        const ok = await invoke("website.design.update", { if_revision: first, palette: "services", font_arabic: "Cairo", button_style: "pill" })
        expect([ok.status, ok.data.error]).toEqual([200, undefined])
        const after = await site()
        expect(after.draft.branding).toMatchObject({ font_arabic: "Cairo", button_style: "pill", colors: { accent: "#1E4E8C" }, store_name: before.draft.branding.store_name })
        for (const k of ["home", "pages", "navigation", "seo", "footer", "contact", "announcement"]) expect(after.draft[k]).toEqual(before.draft[k])
        expect(after.published ?? null).toBeNull()
        expect(after.published_version ?? 0).toBe(0)

        // Another editor (the Apple app) saves in between: the stale revision loses, nothing is overwritten.
        const seen = await revision()
        expect((await invoke("website.update_draft", { patch: { announcement: { en: "Open late", ar: "نفتح متأخرًا" } }, if_revision: seen })).status).toBe(200)
        const stale = await invoke("website.design.update", { if_revision: seen, radius: "4px" })
        expect(stale.status).toBe(409)
        expect(JSON.stringify(stale.data)).toContain("revision_conflict")

        const current = await revision()
        const black = await invoke("website.design.update", { if_revision: current, primary: "#FFFFFF" })
        expect(black.status).toBe(400)
        expect(JSON.stringify(black.data)).toContain("control_not_visible")
        const end = await site()
        expect(end.draft.announcement).toEqual({ en: "Open late", ar: "نفتح متأخرًا" })
        expect(end.draft.branding).toEqual(after.draft.branding)
      })

      it("refuses a template that would draw dark buttons on a dark page, and leaves the draft alone", async () => {
        const c = getContainer()
        const a: any = await provisionTenant(c, { handle: "qa-design", name: "Design Co", industry: "cafe" })
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "owner@qa-design.test" }] } as any })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: a.tenant.id, actor_type: "user", actor_id: result[0].id, role: "owner" }])
        Object.assign(ctx, { id: a.tenant.id, tok: (await issueSession(c, result[0].id, "email")).access_token })
        await createStarterDraft(c, ctx.id, "cafe")
        const branding = { ...(await site()).draft.branding, appearance: "dark", colors: { ...(await site()).draft.branding.colors, primary: "#3B82F6" } }
        expect((await invoke("website.update_draft", { patch: { branding } })).status).toBe(200)
        const before = (await site()).draft
        // validate_draft adds the design checks only for a Website Studio business.
        const hidden = () => invoke("website.validate_draft", { patch: { branding: { ...before.branding, colors: { ...before.branding.colors, primary: "#111111" } } } })
        delete process.env.WEBSITE_STUDIO_QA_BUSINESSES
        const off = await hidden()
        expect([off.status, JSON.stringify(off.data).includes("control_not_visible")]).toEqual([200, false])
        process.env.WEBSITE_STUDIO_QA_BUSINESSES = "qa-design"
        expect(JSON.stringify((await hidden()).data)).toContain("control_not_visible")
        const refused = await invoke("website.apply_template", {})
        expect(refused.status).toBe(400)
        expect(JSON.stringify(refused.data)).toContain("control_not_visible")
        expect((await site()).draft).toEqual(before)
        // Without Website Studio the template applies as before; #518's content rules apply on both paths.
        delete process.env.WEBSITE_STUDIO_QA_BUSINESSES
        expect((await invoke("website.apply_template", {})).status).toBe(200)
        process.env.WEBSITE_STUDIO_QA_BUSINESSES = "qa-design"
        expect((await invoke("website.update_draft", { patch: { branding: before.branding } })).status).toBe(200)
        // With the light appearance the same template applies.
        expect((await invoke("website.update_draft", { patch: { branding: { ...before.branding, appearance: "light" } } })).status).toBe(200)
        expect((await invoke("website.apply_template", {})).status).toBe(200)
      })
      it("keeps the closed font list and the token rules on every path of a Website Studio business (#510 with #516)", async () => {
        const c = getContainer()
        const a: any = await provisionTenant(c, { handle: "qa-design", name: "Design Co", industry: "cafe" })
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "owner@qa-design.test" }] } as any })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: a.tenant.id, actor_type: "user", actor_id: result[0].id, role: "owner" }])
        Object.assign(ctx, { id: a.tenant.id, tok: (await issueSession(c, result[0].id, "email")).access_token })
        await createStarterDraft(c, ctx.id, "cafe")
        process.env.WEBSITE_STUDIO_QA_BUSINESSES = "qa-design"
        const before = (await site()).draft
        const codes = (r: any) => (r.data?.error?.details?.issues ?? []).map((x: any) => x.code)
        // A font outside the closed list is an error for a person too (the design check alone only warns people).
        const font = await invoke("website.update_draft", { patch: { branding: { ...before.branding, font_latin: 'Evil Font"};x{y' } } })
        expect([font.status, codes(font)]).toEqual([400, expect.arrayContaining(["font_not_approved"])])
        // Template syntax other than the closed profile tokens stays refused.
        for (const en of ["{{unknown}}", "{{ constructor }}"]) {
          const t = await invoke("website.update_draft", { patch: { announcement: { en } } })
          expect([t.status, codes(t)]).toEqual([400, expect.arrayContaining(["unsafe_template"])])
        }
        expect((await invoke("website.update_draft", { patch: { announcement: { en: "Welcome to {{trading_name}}" } } })).status).toBe(200)
        // The design update saves through updateDraft: the platform legal links stay and nothing is published.
        const rev = await revision()
        expect((await invoke("website.design.update", { if_revision: rev, button_style: "square" })).status).toBe(200)
        const end: any = await site()
        expect(end.draft.navigation.footer.map((x: any) => x.href)).toEqual(expect.arrayContaining(["https://sedra.one/terms", "https://sedra.one/privacy"]))
        expect(end.draft.branding.font_latin).toBe(before.branding.font_latin)
        expect(end.published ?? null).toBeNull()
      })
    })
  },
})
