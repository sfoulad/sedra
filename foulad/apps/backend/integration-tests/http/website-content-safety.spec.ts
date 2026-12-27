import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { generateSecret } from "../../src/lib/foulad/keys"
import { draftRevision, getSite, publish, writeSiteJson } from "../../src/lib/foulad/website"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { BUSINESS_MODULE } from "../../src/modules/business"

jest.setTimeout(300 * 1000)

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("website content safety on every write path", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const user = async (email: string) => (await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })).result[0].id as string
      const site = () => getSite(getContainer(), ctx.t.id)
      const app = (path: string, body: any, base = "sedra") => api.post(`/${base}/app/businesses/safeco/website/${path}`, body, H(ctx.tok))
      const invoke = (capability: string, input: any) => api.post(`/sedra/app/invoke/${capability}`, { tenant: "safeco", input, idempotency_key: crypto.randomUUID() }, H(ctx.tok))
      let ai: any
      const agent = (capability: string, input: any) => api.post(`/sedra/agent/invoke/${capability}`, { tenant: "safeco", input, idempotency_key: crypto.randomUUID() }, ai)
      const codes = (r: any) => [...new Set((r.data.error?.details?.issues ?? []).map((x: any) => x.code))].sort()

      async function assistant(role: string) {
        const c = getContainer()
        const s = generateSecret("fos_ai")
        const client = await (c.resolve(TENANT_MODULE) as any).createApiClients({ name: "bot " + role, key_hash: s.hash, key_prefix: s.prefix, scopes: { scopes: ["storefront:read", "storefront:write", "catalog:read", "catalog:write"] }, kind: "ai_assistant" })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: ctx.t.id, actor_type: "api_client", actor_id: client.id, role })
        return { headers: { authorization: `Bearer ${s.token}` }, validateStatus: () => true }
      }
      const asset = (name: string) => (getContainer().resolve(WEBSITE_MODULE) as any).createMediaAssets({ tenant_id: ctx.t.id, sha256: crypto.createHash("sha256").update(name).digest("hex"), url: `https://media.sedra.one/media/safeco/uploads/${name}-o.jpg`, content_type: "image/jpeg", bytes: 1, total_bytes: 1 })

      beforeEach(async () => {
        const c = getContainer()
        const a = await provisionTenant(c, { handle: "safeco", name: "Safe Co" })
        for (const k of ["features.website_publishing", "features.ai_integrations"]) await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: a.tenant.id, key: k, value: true, reason: "test", granted_by: "test" })
        ctx.t = a.tenant
        ctx.owner = await user("owner@safeco.test")
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.owner, role: "owner" }])
        ctx.tok = (await issueSession(c, ctx.owner, "email")).access_token
        await site()
        await publish(c, a.tenant.id, "test", "first", false)
        ai = await assistant("manager")
      })

      const unsafePatch = () => ({ home: { sections: [
        { type: "hero", title: { en: "<script>x</script>\u202E" } },
        { type: "image_banner", image_url: "https://elsewhere.example/p.png", href: "//elsewhere.example/login" },
      ] } })

      it("refuses the same content on the app routes, the capability and for an assistant, and saves nothing", async () => {
        const before = draftRevision((await site()).draft)
        const results = [
          await app("draft", unsafePatch()),
          await app("draft", unsafePatch(), "foulad"),
          await app("draft", { ...unsafePatch(), assisted_by: "manual" }),
          await invoke("website.update_draft", { patch: unsafePatch() }),
          await agent("website.update_draft", { patch: unsafePatch() }),
        ]
        for (const r of results) {
          expect(r.status).toBe(400)
          expect(r.data.error.code).toBe("invalid_input")
          expect(r.data.error.details.reason).toBe("draft_validation_failed")
          expect(codes(r).some((x) => ["unsafe_character", "unsafe_markup"].includes(x as string))).toBe(true)
        }
        // External image and ambiguous link on their own are refused too, on every path, with pointers.
        const banner = { home: { sections: [{ type: "image_banner", image_url: "https://elsewhere.example/p.png", href: "//elsewhere.example/x" }] } }
        for (const r of [await app("draft", banner), await invoke("website.update_draft", { patch: banner }), await agent("website.update_draft", { patch: banner })]) {
          expect(r.status).toBe(400)
          expect(codes(r)).toEqual(expect.arrayContaining(["url_not_in_media_library"]))
          expect(r.data.error.details.issues.map((x: any) => x.pointer)).toEqual(expect.arrayContaining(["/home/sections/0/image_url"]))
        }
        expect(draftRevision((await site()).draft)).toBe(before)
      })

      it("holds a stored draft to the same rules at publish and schedule, and leaves the live site alone", async () => {
        const c = getContainer()
        const s = await site()
        const live = JSON.stringify(s.published)
        await writeSiteJson(c, s.id, { draft: { ...s.draft, home: { sections: [{ type: "image_banner", image_url: "https://elsewhere.example/p.png" }] } } })
        const rev = draftRevision((await site()).draft)
        for (const r of [await app("publish", {}), await app("schedule", { run_at: new Date(Date.now() + 3600_000).toISOString(), if_revision: rev })]) {
          expect(r.status).toBe(409)
          expect(r.data.error.details.reason).toBe("draft_validation_failed")
          expect(codes(r)).toEqual(["url_not_in_media_library"])
        }
        // The capability only asks for approval; approving it is held to the same rules.
        const asked = await agent("website.publish", {})
        const decided = await api.post(`/sedra/app/approvals/${asked.data.approval_id}/decide`, { decision: "approve" }, H(ctx.tok))
        expect(decided.data.status).not.toBe("executed")
        expect(JSON.stringify((await site()).published)).toBe(live)
        // The stored draft stays readable so it can be corrected.
        expect((await api.get("/sedra/app/businesses/safeco/website", H(ctx.tok))).status).toBe(200)
      })

      it("keeps legitimate and already published merchant content publishable", async () => {
        const c = getContainer()
        const img = await asset("shop")
        const family = "Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467} welcome"
        const ok = await app("draft", {
          announcement: { en: family, ar: "أهلًا وسهلًا" },
          home: { sections: [{ type: "image_banner", image_url: img.url, href: "https://partner.example/offers" }] },
          navigation: { header: [{ label: { en: "Blog" }, href: "https://blog.partner.example/" }], footer: [{ label: { en: "Privacy" }, href: "/pages/privacy" }, { label: { en: "Email" }, href: "mailto:hello@safeco.test" }] },
        })
        expect(ok.status).toBe(200)
        expect((await app("publish", {})).status).toBe(200)

        // Content that was live before these rules (an external image) is still editable and publishable.
        const s = await site()
        const legacy = { ...s.published, home: { sections: [{ type: "image_banner", id: "sec_old", image_url: "https://elsewhere.example/old.png" }] } }
        await writeSiteJson(c, s.id, { draft: legacy, published: legacy })
        expect((await app("draft", { announcement: { en: "New hours" } })).status).toBe(200)
        const next = await app("publish", {})
        expect(next.status).toBe(200)
        expect((await app("rollback", { version: next.data.published_version - 1 })).status).toBe(200)
      })

      it("keeps sign-in and checkout links on this store and live policy links in the footer", async () => {
        for (const href of ["https://elsewhere.example/checkout", "https://elsewhere.example/go"]) {
          const nav = { navigation: { header: [{ label: { en: href.endsWith("go") ? "Sign in" : "Buy" }, href }], footer: [] } }
          for (const r of [await app("draft", nav), await agent("website.update_draft", { patch: nav })]) {
            expect(r.status).toBe(400)
            expect(codes(r)).toEqual(expect.arrayContaining(["protected_link"]))
          }
        }
        const footer = { navigation: { header: [], footer: [{ label: { en: "Privacy" }, href: "/pages/privacy" }] } }
        expect((await app("draft", footer)).status).toBe(200)
        expect((await app("publish", {})).status).toBe(200)
        const drop = { navigation: { header: [], footer: [] } }
        for (const r of [await agent("website.update_draft", { patch: drop }), await app("draft", { ...drop, assisted_by: "on_device" })]) {
          expect(r.status).toBe(400)
          expect(codes(r)).toEqual(["protected_content"])
        }
        // A person cannot strip it either, but still decides where their own policy link points.
        expect(codes(await app("draft", drop))).toEqual(["protected_content"])
        expect((await app("draft", { navigation: { header: [], footer: [{ label: { en: "Privacy" }, href: "/pages/privacy-notice" }] } })).status).toBe(200)
      })

      it("never strips published legal notices and refuses unreadable colours, on every write path", async () => {
        const legal = { pages: [{ slug: "refund-policy", title: { en: "Refunds" }, sections: [{ type: "text", body: { en: "Merchant text" } }] }] }
        expect((await app("draft", legal)).status).toBe(200)
        expect((await app("publish", {})).status).toBe(200)
        const strip = { pages: [] }
        for (const r of [await app("draft", strip), await invoke("website.update_draft", { patch: strip }), await agent("website.update_draft", { patch: strip })]) {
          expect(r.status).toBe(400)
          expect(codes(r)).toEqual(["protected_content"])
        }
        // Version 1 had no refund page: restoring it would strip the notice, and the draft is left as it was.
        const before = draftRevision((await site()).draft)
        const back = await app("rollback", { version: 1 })
        expect(back.status).toBe(409)
        expect(draftRevision((await site()).draft)).toBe(before)

        const branding = (await site()).draft.branding
        const dark = { branding: { ...branding, colors: { ...branding.colors, background: "#000000", surface: "#000000", text: "#000000", muted: "#000000" } } }
        for (const r of [await app("draft", dark), await invoke("website.update_draft", { patch: dark }), await agent("website.update_draft", { patch: dark })]) {
          expect(r.status).toBe(400)
          expect(codes(r)).toContain("contrast_insufficient")
        }
      })

      it("a published low-contrast palette stays usable after a database round trip", async () => {
        const c = getContainer()
        const row: any = await site()
        const colors = { ...row.draft.branding.colors, background: "#ffffff", surface: "#ffffff", text: "#cccccc", muted: "#dddddd" }
        const older = { ...row.draft, branding: { ...row.draft.branding, colors } }
        await writeSiteJson(c, row.id, { draft: older, published: older })
        expect((await app("draft", { announcement: { en: "Open today" } })).status).toBe(200)
        // The whole branding block sent back unchanged, keys in the client's own order, is accepted too.
        expect((await app("draft", { branding: { ...older.branding, colors } })).status).toBe(200)
        expect((await app("publish", {})).status).toBe(200)
        // A different unreadable palette is still refused.
        expect((await app("draft", { branding: { ...older.branding, colors: { ...colors, text: "#cdcdcd" } } })).status).toBe(400)
      })

      it("an assistant cannot hide or empty a published legal page", async () => {
        const page = (section: any) => ({ pages: [{ slug: "refund-policy", title: { en: "Refunds" }, sections: [section] }] })
        expect((await app("draft", page({ type: "text", body: { en: "Merchant text" } }))).status).toBe(200)
        expect((await app("publish", {})).status).toBe(200)
        for (const s of [{ type: "text", hidden: true, body: { en: "Merchant text" } }, { type: "text", title: { en: "Refunds" }, body: {} }]) {
          for (const r of [await agent("website.update_draft", { patch: page(s) }), await app("draft", page(s))]) {
            expect(r.status).toBe(400)
            expect(codes(r)).toEqual(["protected_content"])
          }
        }
      })

      it("media replacement changes whole image values only, needs a manager and follows the same rules", async () => {
        const from = await asset("from")
        const to = await asset("to")
        const footer = [{ id: "nav_1", label: { en: "A" }, href: "https://shop.example/a" }, { id: "nav_2", label: { en: "Privacy" }, href: "https://shop.example/privacy" }]
        expect((await app("draft", { navigation: { header: [], footer }, home: { sections: [{ type: "image_banner", image_url: from.url }] } })).status).toBe(200)

        const json = JSON.stringify((await site()).draft.navigation.footer)
        const span = json.slice(json.indexOf("https://shop.example/a"), json.lastIndexOf("https://shop.example/privacy") + "https://shop.example/privacy".length)
        const before = draftRevision((await site()).draft)
        const crafted = await agent("media.replace_in_draft", { from_url: span, to_asset_id: to.id })
        expect([200, 400]).toContain(crafted.status)
        const link = await agent("media.replace_in_draft", { from_url: "https://shop.example/a", to_asset_id: to.id })
        expect(link.data.data).toMatchObject({ replaced: 0 })
        expect(draftRevision((await site()).draft)).toBe(before)

        const manager = ai
        ai = await assistant("operator")
        expect((await agent("media.replace_in_draft", { from_url: from.url, to_asset_id: to.id })).status).toBe(403)
        ai = manager
        const done = await agent("media.replace_in_draft", { from_url: from.url, to_asset_id: to.id })
        expect(done.data.data).toMatchObject({ replaced: 1, to_url: to.url })
        const draft: any = (await site()).draft
        expect(draft.home.sections[0].image_url).toBe(to.url)
        // The platform's terms and privacy links (WS-05) are appended to every draft.
        expect(draft.navigation.footer.map((n: any) => n.href)).toEqual([...footer.map((n) => n.href), "https://sedra.one/terms", "https://sedra.one/privacy"])
        expect((await site()).draft_changed_by).toMatchObject({ type: "ai_assistant" })
      })

      it("an image set on a live product does not become website content unless it passes the website rules", async () => {
        const made = await invoke("catalog.products.create", { title: "Live item", variants: [{ title: "Default", price: 1 }], status: "published" })
        const id = made.data.data.id
        const owner = ai
        ai = await assistant("operator")
        const external = "https://elsewhere.example/a.jpg"
        const changed = await agent("catalog.products.update", { id, thumbnail: external, images: [external] })
        // Customers see a published product's pictures at once, so an assistant's change waits for a person.
        expect(changed.data.status).toBe("pending_approval")
        ai = owner
        // A person may set it; the website rules below still keep it out of website content.
        expect((await invoke("catalog.products.update", { id, thumbnail: external, images: [external] })).status).toBe(200)
        const banner = { home: { sections: [{ type: "image_banner", image_url: external }] } }
        for (const r of [await app("draft", banner), await agent("website.update_draft", { patch: banner })]) {
          expect(r.status).toBe(400)
          expect(codes(r)).toEqual(["url_not_in_media_library"])
        }
        // The template builder skips product photos that are not library images, so it still produces a valid draft.
        const built = await invoke("website.apply_template", {})
        expect(built.status).toBe(200)
        expect(JSON.stringify((await site()).draft)).not.toContain("elsewhere.example")
      })
    })
  },
})
