import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { generateSecret } from "../../src/lib/foulad/keys"
import { draftRevision, getSite, publish, updateDraft } from "../../src/lib/foulad/website"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { BUSINESS_MODULE } from "../../src/modules/business"

jest.setTimeout(300 * 1000)

/**
 * Website Studio before and after (website.diff, website.discard_draft with change_id), over HTTP against Postgres, with
 * the Apple app (a person's session) and two AI assistants (ChatGPT and Claude, API clients) editing one draft:
 * stale accept and discard are refused, simultaneous edits lose nothing, the live website is never touched.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: { WEBSITE_STUDIO_QA_BUSINESSES: "offco" },
  testSuite: ({ api, getContainer }) => {
    describe("Website compare and per-change discard", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const P = "/sedra/app/businesses/offco/website"
      const apple = {
        diff: (q = "") => api.get(`${P}/diff${q}`, H(ctx.owner)),
        edit: (patch: any, if_revision?: string) => api.post(`${P}/draft`, { ...patch, ...(if_revision ? { if_revision } : {}) }, H(ctx.owner)),
        discard: (body: any) => api.post(`${P}/draft/discard`, body, H(ctx.owner)),
      }
      const ai = (who: "chatgpt" | "claude", cap: string, input: any, extra: any = {}) => api.post(`/sedra/agent/invoke/${cap}`, { tenant: "offco", input, idempotency_key: crypto.randomUUID(), ...extra }, H(ctx[who]))
      const reason = (r: any) => r.data.error?.details?.reason ?? r.data.details?.reason
      const draft = async () => (await getSite(getContainer(), ctx.t.id)).draft as any
      /** The live website and its history: comparing, accepting and discarding never change them. */
      const live = async () => {
        const s = await getSite(getContainer(), ctx.t.id)
        const versions = await (getContainer().resolve(WEBSITE_MODULE) as any).listWebsiteVersions({ tenant_id: ctx.t.id }, { take: 100 })
        return JSON.stringify([s.published, s.published_version, versions.map((v: any) => [v.version, v.config])])
      }

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        process.env.WEBSITE_STUDIO_QA_BUSINESSES = "offco"
        const a = await provisionTenant(c, { handle: "offco", name: "Off Co" })
        await tenants.updateTenants({ id: a.tenant.id, settings: { test_business: true } })
        await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: a.tenant.id, key: "features.website_publishing", value: true, reason: "test", granted_by: "test" })
        ctx.t = a.tenant
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "owner@offco.test" }] } as any })
        await tenants.createTenantMembers([{ tenant_id: a.tenant.id, actor_type: "user", actor_id: result[0].id, role: "owner" }])
        ctx.owner = (await issueSession(c, result[0].id, "email")).access_token
        for (const who of ["chatgpt", "claude"]) {
          const s = generateSecret("fos_ai")
          const client = await tenants.createApiClients({ name: who, key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ["storefront:read", "storefront:write"] } })
          await tenants.createTenantMembers({ tenant_id: a.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
          ctx[who] = s.token
        }
        await getSite(c, a.tenant.id)
        await updateDraft(c, a.tenant.id, { announcement: { en: "Open daily", ar: "مفتوح يوميًا" } })
        await publish(c, a.tenant.id, "test", "first", false)
      })

      it("explains each change in English and Arabic and returns both configurations", async () => {
        const before = await live()
        const d = await draft()
        const hero = d.home.sections.find((s: any) => s.type === "hero")
        const edit = await ai("chatgpt", "website.update_draft", { patch: { branding: { colors: { ...d.branding.colors, accent: "#7a1f1f" } }, home: { sections: d.home.sections.map((s: any) => (s.id === hero.id ? { ...s, title: { en: "Fresh bread", ar: "خبز طازج" } } : s)) } } })
        expect(edit.status).toBe(200)
        const r = await apple.diff("?include_config=true")
        expect(r.status).toBe(200)
        const ids = r.data.changes.map((x: any) => x.id)
        expect(ids).toEqual(expect.arrayContaining(["token:colors.accent", `section:home:${hero.id}`]))
        for (const x of r.data.changes) {
          expect(x.summary.en.length).toBeGreaterThan(5)
          expect(x.summary.ar).toMatch(/[\u0600-\u06FF]/)
          expect(x.can_discard).toBe(true)
        }
        expect(r.data.before.config.announcement.ar).toBe("مفتوح يوميًا")
        expect(r.data.after.config.home.sections[0].title.ar).toBe("خبز طازج")
        // The earlier fields of website.diff are unchanged.
        expect(r.data).toMatchObject({ has_changes: true, never_published: false, settings: ["branding"], published_version: 1, compared_version: 1 })
        expect(await live()).toBe(before)
      })

      it("undoes one change and keeps the others; stale accept and discard from any client are refused", async () => {
        const before = await live()
        await apple.edit({ announcement: { en: "Sale", ar: "تخفيضات" } })
        const reviewed = (await ai("claude", "website.diff", {})).data.data.draft_revision
        // ChatGPT edits after Claude's review: Claude and Apple now hold a stale revision.
        const d = await draft()
        expect((await ai("chatgpt", "website.update_draft", { patch: { branding: { radius: "2px" } }, if_revision: reviewed })).status).toBe(200)

        const staleAccept = await ai("claude", "website.diff", { if_revision: reviewed })
        expect([staleAccept.status, reason(staleAccept)]).toEqual([409, "revision_conflict"])
        const staleDiscard = await ai("claude", "website.discard_draft", { change_id: "setting:announcement", if_revision: reviewed })
        expect([staleDiscard.status, reason(staleDiscard)]).toEqual([409, "revision_conflict"])
        const staleApple = await apple.discard({ change_id: "setting:announcement", if_revision: reviewed })
        expect([staleApple.status, reason(staleApple)]).toEqual([409, "revision_conflict"])
        const staleAll = await apple.discard({ if_revision: reviewed })
        expect([staleAll.status, reason(staleAll)]).toEqual([409, "revision_conflict"])
        const staleEdit = await apple.edit({ announcement: null }, reviewed)
        expect([staleEdit.status, reason(staleEdit)]).toEqual([409, "revision_conflict"])
        expect((await draft()).announcement.en).toBe("Sale")
        expect((await draft()).branding.radius).toBe("2px")

        const unguarded = await ai("claude", "website.discard_draft", { change_id: "setting:announcement" })
        expect([unguarded.status, reason(unguarded)]).toEqual([400, "revision_required"])

        const now = (await apple.diff()).data.draft_revision
        const dry = await ai("claude", "website.discard_draft", { change_id: "setting:announcement", if_revision: now }, { dry_run: true })
        expect(dry.status).toBe(200)
        expect((await draft()).announcement.en).toBe("Sale")
        const done = await apple.discard({ change_id: "setting:announcement", if_revision: now })
        expect(done.status).toBe(200)
        const after = await draft()
        expect(after.announcement).toEqual({ en: "Open daily", ar: "مفتوح يوميًا" })
        expect(after.branding.radius).toBe("2px")
        expect(after.home).toEqual(d.home)
        const gone = await apple.discard({ change_id: "setting:announcement", if_revision: done.data.draft_revision })
        expect([gone.status, reason(gone)]).toEqual([404, "change_not_found"])
        expect(await live()).toBe(before)
      })

      it("loses nothing when Apple, ChatGPT and Claude edit at the same moment", async () => {
        const c = getContainer()
        for (let round = 0; round < 3; round++) {
          const radius = `${round + 3}px`
          const results = await Promise.all([
            apple.edit({ announcement: { en: `apple ${round}` } }),
            ai("chatgpt", "website.update_draft", { patch: { branding: { radius } } }),
            ai("claude", "website.update_draft", { patch: { seo: { title: { en: `claude ${round}` } } } }),
          ])
          // Each edit is saved or refused as a conflict; a saved edit is still there afterwards.
          const d = await draft()
          const kept = [d.announcement?.en === `apple ${round}`, d.branding.radius === radius, d.seo?.title?.en === `claude ${round}`]
          results.forEach((r, i) => (r.status === 200 ? expect(kept[i]).toBe(true) : expect([r.status, reason(r)]).toEqual([409, "revision_conflict"])))
        }
        // Two writers from one revision: exactly one wins.
        const revision = draftRevision(await draft(), (await getSite(c, ctx.t.id)).theme_id)
        const two = await Promise.allSettled([
          updateDraft(c, ctx.t.id, { announcement: { en: "first" } }, undefined, revision),
          updateDraft(c, ctx.t.id, { announcement: { en: "second" } }, undefined, revision),
        ])
        expect(two.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"])
      })

      it("binds publishing and its approval to the compared draft", async () => {
        const before = await live()
        await apple.edit({ announcement: { en: "compared" } })
        const compared = (await ai("chatgpt", "website.diff", {})).data.data.draft_revision
        const asked = await ai("chatgpt", "website.publish", { if_revision: compared })
        expect(asked.data.status).toBe("pending_approval")
        await apple.edit({ announcement: { en: "edited after the comparison" } })
        // Asking again with the old revision is refused, and so is approving the earlier request.
        const again = await ai("claude", "website.publish", { if_revision: compared })
        expect([again.status, reason(again)]).toEqual([409, "revision_conflict"])
        const decided = await api.post(`/sedra/app/approvals/${asked.data.approval_id}/decide`, { decision: "approve" }, H(ctx.owner))
        expect(JSON.stringify(decided.data)).toContain("revision_conflict")
        const direct = await api.post(`${P}/publish`, { if_revision: compared }, H(ctx.owner))
        expect([direct.status, reason(direct)]).toEqual([409, "revision_conflict"])
        expect(await live()).toBe(before)
        const now = (await apple.diff()).data.draft_revision
        expect((await api.post(`${P}/publish`, { if_revision: now }, H(ctx.owner))).status).toBe(200)
      })

      it("treats a theme-only switch as a new revision, so nothing unreviewed is published", async () => {
        const c = getContainer()
        const site = await getSite(c, ctx.t.id)
        // An older theme with a section it supports; switching to the Sedra theme changes nothing in the configuration.
        await (c.resolve(WEBSITE_MODULE) as any).updateWebsites({ id: site.id, theme_id: "retail", theme_version: 1 })
        await updateDraft(c, ctx.t.id, { home: { sections: [{ id: "sec_hero", type: "hero", title: { en: "Hello" } }] } })
        await publish(c, ctx.t.id, "test", "older theme", false)
        const before = await live()
        const compared = (await ai("chatgpt", "website.diff", {})).data.data.draft_revision
        const asked = await ai("chatgpt", "website.publish", { if_revision: compared })
        expect(asked.data.status).toBe("pending_approval")
        const config = JSON.stringify(await draft())
        const switched = await apple.edit({ theme_id: "sedra" })
        expect(switched.status).toBe(200)
        expect(JSON.stringify(await draft())).toBe(config)
        expect(switched.data.draft_revision).not.toBe(compared)
        const direct = await api.post(`${P}/publish`, { if_revision: compared }, H(ctx.owner))
        expect([direct.status, reason(direct)]).toEqual([409, "revision_conflict"])
        const decided = await api.post(`/sedra/app/approvals/${asked.data.approval_id}/decide`, { decision: "approve" }, H(ctx.owner))
        expect(JSON.stringify(decided.data)).toContain("revision_conflict")
        expect(await live()).toBe(before)
        // Discarding that one change writes the theme back.
        const back = await apple.discard({ change_id: "theme", if_revision: switched.data.draft_revision })
        expect(back.status).toBe(200)
        expect((await getSite(c, ctx.t.id)).theme_id).toBe("retail")
      })

      it("keeps the new behaviour off for a business without Website Studio", async () => {
        process.env.WEBSITE_STUDIO_QA_BUSINESSES = ""
        await apple.edit({ announcement: { en: "off" } })
        const before = await live()
        const plain = await apple.diff()
        expect(plain.status).toBe(200)
        expect(Object.keys(plain.data).sort()).toEqual(["draft_changed_by", "draft_revision", "has_changes", "home", "never_published", "pages", "published_version", "settings"])
        const revision = plain.data.draft_revision
        const refused = [
          await apple.diff("?include_config=true"),
          await apple.diff(`?if_revision=${revision}`),
          await apple.discard({ if_revision: revision }),
          await apple.discard({ change_id: "setting:announcement", if_revision: revision }),
          await ai("claude", "website.discard_draft", { change_id: "setting:announcement", if_revision: revision }),
          await ai("claude", "website.publish", { if_revision: revision }),
          await api.post(`${P}/publish`, { if_revision: revision }, H(ctx.owner)),
        ]
        for (const r of refused) expect([r.status, reason(r)]).toEqual([403, "website_studio_disabled"])
        expect(await live()).toBe(before)
        expect((await draft()).announcement.en).toBe("off")
      })

      it("compares with an earlier version, which can only be restored whole", async () => {
        await updateDraft(getContainer(), ctx.t.id, { announcement: { en: "second version" } })
        await publish(getContainer(), ctx.t.id, "test", "second", false)
        const r = await ai("chatgpt", "website.diff", { against_version: 1 })
        expect(r.data.data).toMatchObject({ compared_version: 1, published_version: 2 })
        expect(r.data.data.changes.map((x: any) => [x.id, x.can_discard])).toEqual([["setting:announcement", false]])
        expect((await ai("chatgpt", "website.diff", { against_version: 9 })).status).toBe(404)
      })
    })
  },
})
