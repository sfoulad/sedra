import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { getSite, publish, updateDraft, draftRevision } from "../../src/lib/foulad/website"
import dns from "dns/promises"
import https from "https"
import { EventEmitter } from "events"
import { storedMedia } from "../../src/lib/foulad/website-media"
import { generateSecret } from "../../src/lib/foulad/keys"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { BUSINESS_MODULE } from "../../src/modules/business"

jest.setTimeout(300 * 1000)

const sharp = require("sharp") as typeof import("sharp")
const png = (color: string, w = 1600, h = 900) => sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer()

/**
 * Website Studio artwork over HTTP against Postgres: a chat file and an upload link put images in the library; a chosen
 * image goes to one slot of the draft in English and Arabic; the published website stays as it was; other businesses,
 * viewers, external links and stale revisions are refused.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Website Studio artwork", () => {
      const ctx: Record<string, any> = {}
      let netSpies: jest.SpyInstance[] = []
      const realRead = storedMedia.read
      const realFetch = global.fetch
      // Stored files get their production form (https on the media host) instead of the local disk's http address.
      const ingest = { MEDIA_INGEST_URL: "https://ingest.test", MEDIA_INGEST_TOKEN: "t".repeat(32) }
      const stored: Record<string, Buffer> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const call = (name: string, input: any, o: { as?: string; tenant?: string; dry_run?: boolean } = {}) =>
        api.post(`/sedra/app/invoke/${name}`, { tenant: o.tenant ?? "qa-artco", input, idempotency_key: `k-${Math.random().toString(36).slice(2)}-key`, ...(o.dry_run ? { dry_run: true } : {}) }, H(ctx[`tok_${o.as ?? "owner"}`]))
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      const attach = async (color: string, o: { tenant?: string; as?: string } = {}) => {
        const body = await png(color)
        // The guarded download resolves a public address and connects through https.request; both are answered here, so no network is used.
        netSpies.forEach((x) => x.mockRestore())
        netSpies = [
          jest.spyOn(dns, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as any),
          jest.spyOn(https, "request").mockImplementation(((_o: any, cb: any) => {
            const req: any = new EventEmitter()
            req.setTimeout = () => req
            req.destroy = () => undefined
            req.end = () => {
              const res: any = new EventEmitter()
              res.statusCode = 200
              res.headers = { "content-type": "image/png", "content-length": String(body.length) }
              res.destroy = () => undefined
              cb(res)
              setImmediate(() => { res.emit("data", body); res.emit("end") })
            }
            return req
          }) as any),
        ]
        const r = await call("media.import_attachment", { file: { download_url: "https://files.example/chat.png", file_id: "file_1", mime_type: "image/png", file_name: "art.png" }, ai_generated: true }, o)
        if (r.data?.data?.asset) stored[r.data.data.asset.url] = body
        return r
      }
      const putGif = async (color: string) => {
        const gif = await sharp(await png(color, 64, 64)).gif().toBuffer()
        const link = await call("media.upload_url.create", {})
        return api.put(new URL(link.data.data.upload_url).pathname, gif, { headers: { "content-type": "image/gif" }, validateStatus: () => true })
      }
      const hero = (cfg: any) => cfg.home.sections.find((s: any) => s.type === "hero")

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        // Website Studio is on only for listed synthetic test businesses (the "qa-" handle marks them).
        process.env.WEBSITE_STUDIO_QA_BUSINESSES = "qa-artco,qa-otherart"
        const a = await provisionTenant(c, { handle: "qa-artco", name: "Art Co" })
        const b = await provisionTenant(c, { handle: "qa-otherart", name: "Other Art" })
        for (const t of [a.tenant, b.tenant]) await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t.id, key: "features.website_publishing", value: true, reason: "test", granted_by: "test" })
        Object.assign(ctx, { t: a.tenant })
        ctx.owner = await user("owner@artco.test")
        ctx.viewer = await user("viewer@artco.test")
        ctx.other = await user("owner@otherart.test")
        await tenants.createTenantMembers([
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.owner, role: "owner" },
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.viewer, role: "viewer" },
          { tenant_id: b.tenant.id, actor_type: "user", actor_id: ctx.other, role: "owner" },
        ])
        for (const k of ["owner", "viewer", "other"]) ctx[`tok_${k}`] = (await issueSession(c, ctx[k], "email")).access_token
        const s = await getSite(c, a.tenant.id)
        const sections = [{ type: "hero", title: { en: "Welcome", ar: "أهلا" } }, ...s.draft.home.sections.filter((x: any) => x.type !== "hero")]
        await updateDraft(c, a.tenant.id, { home: { sections } })
        await publish(c, a.tenant.id, "test", "first", false)
        storedMedia.read = async (url) => stored[url]
        Object.assign(process.env, ingest)
        global.fetch = (async (input: any, init?: any) => (String(input).startsWith(ingest.MEDIA_INGEST_URL) ? new Response("ok") : realFetch(input, init))) as typeof fetch
      })
      afterEach(() => {
        netSpies.forEach((x) => x.mockRestore()); netSpies = []; storedMedia.read = realRead; global.fetch = realFetch
        for (const k of [...Object.keys(ingest), "WEBSITE_STUDIO_QA_BUSINESSES"]) delete process.env[k]
      })

      it("chat file to draft: choose, preview, assign in English and Arabic; nothing is published", async () => {
        const saved = await attach("#884422")
        expect(saved.status).toBe(200)
        const asset = saved.data.data.asset
        expect(asset).toMatchObject({ source: "ai", source_url: null, content_type: "image/jpeg" })
        expect(asset.variants.map((v: any) => v.width)).toEqual([480, 960, 1600])

        const slots = (await call("website.media.slots", {})).data.data
        const slot = slots.slots.find((x: any) => x.section_type === "hero").slot
        const before = await getSite(getContainer(), ctx.t.id)
        const input = { slot, asset_id: asset.id, alt: { en: "Shop front", ar: "واجهة المتجر" }, if_revision: slots.draft_revision, merchant_selected: true }

        const dry = await call("website.media.assign", input, { dry_run: true })
        expect(dry.data.preview ?? dry.data.data?.preview).toMatchObject({ after: { url: asset.url } })
        expect(draftRevision((await getSite(getContainer(), ctx.t.id)).draft)).toBe(slots.draft_revision)

        const done = await call("website.media.assign", input)
        expect(done.status).toBe(200)
        const after = await getSite(getContainer(), ctx.t.id)
        expect(hero(after.draft)).toMatchObject({ image_url: asset.url, image_alt: input.alt, title: { en: "Welcome", ar: "أهلا" } })
        expect(after.published).toEqual(before.published)
        expect(after.published_version).toBe(before.published_version)
        expect({ ...after.draft, home: undefined }).toEqual({ ...before.draft, home: undefined })
        expect(after.draft.home.sections.slice(1)).toEqual(before.draft.home.sections.slice(1))
        const compare = (await call("website.media.slots", {})).data.data.slots.find((x: any) => x.slot === slot)
        expect(compare).toMatchObject({ url: asset.url, published_url: null })

        // The same revision again (another client edited in between) is refused and changes nothing.
        const stale = await call("website.media.assign", input)
        expect(stale.status).toBe(409)
        expect(stale.data.error?.details?.reason).toBe("revision_conflict")

        const cropped = await call("media.crop", { id: asset.id, x: 0, y: 0, width: 0.5, height: 1 })
        expect(cropped.status).toBe(200)
        expect(cropped.data.data.asset).toMatchObject({ width: 800, height: 900 })
        expect(cropped.data.data.asset.id).not.toBe(asset.id)
      })

      it("is refused while Website Studio is off for the business", async () => {
        delete process.env.WEBSITE_STUDIO_QA_BUSINESSES
        for (const r of [await call("website.media.slots", {}), await attach("#010101"), await call("media.crop", { id: "med_none", x: 0, y: 0, width: 1, height: 1 }), await call("website.media.assign", { slot: "/seo/image_url", asset_id: "med_none", if_revision: "r", merchant_selected: true })]) {
          expect(r.data.error?.details?.reason).toBe("website_studio_disabled")
        }
        // GIF uploads are refused by the shared image validation, whether or not the Studio is on.
        expect((await putGif("#123456")).status).toBe(400)
        process.env.WEBSITE_STUDIO_QA_BUSINESSES = "qa-artco"
        expect((await putGif("#654321")).status).toBe(400)
      })

      it("an assistant places an image although a person's telephone, mail and outside links are elsewhere in the draft", async () => {
        const c = getContainer()
        const links = [{ label: { en: "Call" }, href: "tel:+97317000000" }, { label: { en: "Mail" }, href: "mailto:hello@artco.test" }, { label: { en: "Map" }, href: "https://maps.example/artco" }]
        const site = await getSite(c, ctx.t.id)
        const home = { sections: [...site.draft.home.sections, { type: "cta_band", title: { en: "Visit us" }, id: "s_contact", cta: links[2] }] }
        await updateDraft(c, ctx.t.id, { home, navigation: { ...site.draft.navigation, footer: links } })
        const s = generateSecret("fos_ai")
        const tenants: any = c.resolve(TENANT_MODULE)
        const client = await tenants.createApiClients({ name: "bot", key_hash: s.hash, key_prefix: s.prefix, scopes: { scopes: ["storefront:read", "storefront:write"] }, kind: "ai_assistant" })
        await tenants.createTenantMembers({ tenant_id: ctx.t.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        const agent = (capability: string, input: any) => api.post(`/sedra/agent/invoke/${capability}`, { tenant: "qa-artco", input, idempotency_key: `k-${Math.random().toString(36).slice(2)}-key` }, H(s.token))
        const asset = (await attach("#778899")).data.data.asset
        const slots = (await agent("website.media.slots", {})).data.data
        const before = await getSite(c, ctx.t.id)
        const done = await agent("website.media.assign", { slot: slots.slots[0].slot, asset_id: asset.id, alt: { en: "Shop front", ar: "واجهة المتجر" }, if_revision: slots.draft_revision, merchant_selected: true })
        expect([done.status, done.data.error]).toEqual([200, undefined])
        const after = await getSite(c, ctx.t.id)
        expect(after.draft.navigation).toEqual(before.draft.navigation)
        expect(hero(after.draft).image_url).toBe(asset.url)
      })

      it("refuses another business's image, viewers, external links in the draft and SVG uploads", async () => {
        const mine = (await attach("#112233")).data.data.asset
        const theirs = (await attach("#445566", { tenant: "qa-otherart", as: "other" })).data.data.asset
        const slots = (await call("website.media.slots", {})).data.data
        const slot = slots.slots[0].slot
        const input = { slot, alt: { en: "a", ar: "ب" }, if_revision: slots.draft_revision, merchant_selected: true }
        expect((await call("website.media.assign", { ...input, asset_id: theirs.id })).status).toBe(404)
        expect((await call("media.crop", { id: theirs.id, x: 0, y: 0, width: 1, height: 1 })).status).toBe(404)
        expect((await call("website.media.assign", { ...input, asset_id: mine.id }, { as: "viewer" })).status).toBe(403)
        expect((await call("website.media.assign", { ...input, asset_id: mine.id }, { as: "other" })).status).toBeGreaterThanOrEqual(403)

        const s = await getSite(getContainer(), ctx.t.id)
        const sections = s.draft.home.sections.map((x: any) => (x.type === "hero" ? { ...x, image_url: "https://elsewhere.example/a.jpg" } : x))
        const external = await call("website.update_draft", { patch: { home: { sections } } })
        expect(external.status).toBe(400)
        expect(JSON.stringify(external.data)).toContain("url_not_in_media_library")

        const link = await call("media.upload_url.create", {})
        const path = new URL(link.data.data.upload_url).pathname
        const svg = await api.put(path, "<svg xmlns='http://www.w3.org/2000/svg'/>", { headers: { "content-type": "image/png" }, validateStatus: () => true })
        expect(svg.status).toBe(400)
        expect(draftRevision((await getSite(getContainer(), ctx.t.id)).draft)).toBe(slots.draft_revision)
      })
    })
  },
})
