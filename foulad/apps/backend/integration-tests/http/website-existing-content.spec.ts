import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { invoke } from "../../src/lib/foulad/pipeline"
import { schedulePublish } from "../../src/lib/foulad/theme-store"
import { draftRevision, getSite, publish, rollback, updateDraft, writeSiteJson } from "../../src/lib/foulad/website"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(300 * 1000)

const sha = (v: unknown) => crypto.createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex")

/**
 * Existing content stays editable under the website content rules: only what a write adds or changes is checked against the
 * current rules (content already stored in the draft or the published site passes unchanged), and a few approvals are bound
 * to the state they were created for. Real Postgres, app routes and the capability pipeline.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("existing website content under the content rules", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const base = () => `/sedra/app/businesses/${ctx.t.handle}`
      const web = () => getContainer().resolve(WEBSITE_MODULE) as any
      const row = async () => (await web().listWebsites({ tenant_id: ctx.t.id }, { take: 1 }))[0]
      const user = async (email: string) => (await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })).result[0].id as string
      const ai = () => ({ type: "api_client" as const, id: ctx.clientId, scopes: "*" as const, platformAdmin: false, memberships: { [ctx.t.id]: "manager" as const } })
      let n = 0
      const call = async (actor: any, capability: string, input: any, extra: any = {}): Promise<any> => invoke(getContainer(), actor, { capability, tenant: ctx.t.id, input, idempotency_key: `ex-${++n}-${Date.now()}-0001`, ...extra }, { channel: "mcp" })
      const approvalRow = async (id: string) => (await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listApprovalRequests({ id }, { take: 1 }))[0]
      const decide = (id: string) => api.post(`/sedra/app/approvals/${id}/decide`, { decision: "approve" }, H(ctx.tok_owner))
      const draftPost = (body: any) => api.post(`${base()}/website/draft`, body, H(ctx.tok_owner))
      const codes = (r: any) => (r.data?.error?.details?.issues ?? []).map((x: any) => x.code)
      /** Stores a configuration the way an earlier release did: directly, as both the draft and the published site. */
      const seed = async (patch: Record<string, unknown>, o: { published?: boolean } = {}) => {
        const r = await row()
        const draft = { ...r.draft, ...patch }
        await writeSiteJson(getContainer(), r.id, { draft, ...(o.published === false ? {} : { published: draft }) }, o.published === false ? {} : { published_version: 1 })
        return draft
      }

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const a = await provisionTenant(c, { handle: "exshop", name: "Ex Shop", settings: { test_business: true } })
        await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: a.tenant.id, key: "features.website_publishing", value: true, reason: "test", granted_by: "test" })
        Object.assign(ctx, { t: a.tenant })
        ctx.owner = await user("owner@exshop.test")
        await tenants.createTenantMembers([{ tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.owner, role: "owner" }])
        const client = await tenants.createApiClients({ name: "Ex AI", key_prefix: "fos_ex", key_hash: "x".repeat(64), scopes: { scopes: ["storefront:read", "storefront:write"] } })
        ctx.clientId = client.id
        await tenants.createTenantMembers({ tenant_id: a.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        ctx.tok_owner = (await issueSession(c, ctx.owner, "email")).access_token
        await getSite(c, a.tenant.id)
      })

      it("a: text that is already stored is accepted when it is sent again; new text and an assistant's text stay under the full rules", async () => {
        await seed({ announcement: { en: "Hello {{unknown}}" } })
        const again = await draftPost({ announcement: { en: "Hello {{unknown}}" }, seo: { title: { en: "Ex Shop" } } })
        expect([again.status, again.data?.error]).toEqual([200, undefined])
        const fresh = await draftPost({ announcement: { en: "Hello {{other}}" } })
        expect([fresh.status, codes(fresh)]).toEqual([400, expect.arrayContaining(["unsafe_template"])])
        const viaAi = await call(ai(), "website.update_draft", { patch: { announcement: { en: "Hello {{unknown}}" } } })
        expect([viaAi.ok, (viaAi.error?.details?.issues ?? []).map((x: any) => x.code)]).toEqual([false, expect.arrayContaining(["unsafe_template"])])
      })

      it("b: a long stored page can be sent again alongside a small change; only what a write adds counts toward the size limit", async () => {
        const long = Array.from({ length: 14 }, () => ({ type: "text", body: { en: "x".repeat(4900) } }))
        const pages = [{ slug: "terms-and-conditions", title: { en: "Terms" }, sections: long }]
        await seed({ pages })
        const small = await draftPost({ pages, announcement: { en: "Open late" } })
        expect([small.status, small.data?.error]).toEqual([200, undefined])
        const grown = await draftPost({ pages: [...pages, { slug: "more", title: { en: "More" }, sections: long.map((s) => ({ ...s, body: { en: "y".repeat(4900) } })) }] })
        expect(grown.status).toBeGreaterThanOrEqual(400)
      })

      it("c: a stored reference to an item that no longer exists is a warning when sent again; a new unknown reference is refused", async () => {
        const gone = { type: "product_collection", product_ids: ["prod_gone_0001"] }
        await seed({ home: { sections: [{ type: "hero", title: { en: "Hi" } }, gone] } })
        const draft: any = (await row()).draft
        const again = await draftPost({ home: draft.home, announcement: { en: "Sale" } })
        expect([again.status, again.data?.error]).toEqual([200, undefined])
        expect((again.data.validation_warnings ?? []).map((x: any) => x.code)).toEqual(expect.arrayContaining(["unknown_reference"]))
        const added = await draftPost({ home: { sections: [...draft.home.sections, { type: "product_collection", product_ids: ["prod_new_unknown"] }] } })
        expect([added.status, codes(added)]).toEqual([400, expect.arrayContaining(["unknown_reference"])])
        const viaAi = await call(ai(), "website.update_draft", { patch: { home: draft.home } })
        expect([viaAi.ok, (viaAi.error?.details?.issues ?? []).map((x: any) => x.code)]).toEqual([false, expect.arrayContaining(["unknown_reference"])])
      })

      it("d: a discard or schedule-cancel approval made for an older draft revision is refused", async () => {
        await call(ai(), "website.update_draft", { patch: { announcement: { en: "first" } } })
        expect((await api.post(`${base()}/website/publish`, {}, H(ctx.tok_owner))).status).toBe(200)
        for (const cap of ["website.discard_draft", "website.schedule.cancel"]) {
          await call(ai(), "website.update_draft", { patch: { announcement: { en: `draft for ${cap}` } } })
          if (cap === "website.schedule.cancel") await schedulePublish(getContainer(), ctx.t.id, `user:${ctx.owner}`, { run_at: new Date(Date.now() + 3600_000 * 24).toISOString(), if_revision: draftRevision((await row()).draft) })
          const p = await call(ai(), cap, {})
          expect(p.status).toBe("pending_approval")
          expect((await approvalRow(p.approval_id)).input).toMatchObject({ if_revision: draftRevision((await row()).draft) })
          await call(ai(), "website.update_draft", { patch: { announcement: { en: `newer work after ${cap}` } } })
          // The edit expires nothing by itself for these; execution must refuse a moved revision.
          const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
          await pg.raw("update foulad_approval_request set status = 'pending', result = null where id = ?", [p.approval_id])
          const d = await decide(p.approval_id)
          expect(JSON.stringify(d.data)).toContain("snapshot_changed")
          expect((await row()).draft.announcement.en).toBe(`newer work after ${cap}`)
        }
        const current = await call(ai(), "website.discard_draft", {})
        expect((await decide(current.approval_id)).status).toBe(200)
        const legacy = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).createApprovalRequests({ tenant_id: ctx.t.id, capability: "website.discard_draft", input: {}, preview: {}, requested_by_type: "api_client", requested_by_id: ctx.clientId, expires_at: new Date(Date.now() + 3600_000) })
        expect(JSON.stringify((await decide(legacy.id)).data)).toContain("approval_not_bound")
      })

      it("d2: with nothing to discard or cancel, the earlier refusal still comes first and no approval is created", async () => {
        const d = await call(ai(), "website.discard_draft", {})
        expect([d.ok, d.error?.details?.reason]).toEqual([false, "never_published"])
        const c = await call(ai(), "website.schedule.cancel", {})
        expect([c.ok, c.error?.details?.reason]).toEqual([false, "no_schedule"])
        // The same probes as the acceptance helper: an earlier caller that sends no if_revision still replaces the draft.
        const u = await call(ai(), "website.update_draft", { patch: { name: { en: "QA site", ar: "موقع" } } })
        expect([u.ok, u.error?.details?.reason]).toEqual([false, "draft_validation_failed"])
        expect((await call(ai(), "website.apply_template", {})).ok).toBe(true)
      })

      it("e: a footer that already has many links stays editable; only a write that adds links is limited", async () => {
        const footer = Array.from({ length: 19 }, (_, i) => ({ id: `nav_${i}`, label: { en: `Link ${i}` }, href: `/pages/p${i}` }))
        await seed({ navigation: { header: [], footer } })
        const same = await draftPost({ navigation: { header: [], footer }, announcement: { en: "Open" } })
        expect([same.status, same.data?.error]).toEqual([200, undefined])
        expect((await draftPost({ announcement: { en: "Open again" } })).status).toBe(200)
        const more = await draftPost({ navigation: { header: [], footer: [...footer, { label: { en: "One more" }, href: "/pages/more" }] } })
        expect([more.status, codes(more)]).toEqual([400, expect.arrayContaining(["mandatory_footer_full"])])
        const fewer = await draftPost({ navigation: { header: [], footer: footer.slice(0, 5) } })
        expect(fewer.status).toBe(200)
      })

      it("f: a person can remove a published shipping or legal page deliberately; assistants cannot; terms and privacy stay protected", async () => {
        const text = [{ type: "text", body: { en: "Delivery within two days" } }]
        const shipping = { slug: "shipping-policy", title: { en: "Shipping" }, sections: text }
        const terms = { slug: "terms", title: { en: "Terms" }, sections: text }
        await seed({ pages: [shipping, terms] })
        const without = [terms]
        const refused = await draftPost({ pages: without })
        expect([refused.status, codes(refused)]).toEqual([400, ["protected_content"]])
        const viaAi = await call(ai(), "website.update_draft", { patch: { pages: without }, confirm_legal_removal: true })
        expect(viaAi.ok).toBe(false)
        const viaAiRoute = await draftPost({ pages: without, assisted_by: "cloud", confirm_legal_removal: true })
        expect(viaAiRoute.status).toBe(400)
        const protectedTerms = await draftPost({ pages: [shipping], confirm_legal_removal: true })
        expect([protectedTerms.status, codes(protectedTerms)]).toEqual([400, ["protected_content"]])
        const ok = await draftPost({ pages: without, confirm_legal_removal: true })
        expect([ok.status, ok.data?.error]).toEqual([200, undefined])
        expect((await row()).draft.pages.map((p: any) => p.slug)).toEqual(["terms"])
        // The confirmed removal also goes live: publishing the draft is not refused for it.
        expect((await api.post(`${base()}/website/publish`, {}, H(ctx.tok_owner))).status).toBe(200)
        expect((await row()).published.pages.map((p: any) => p.slug)).toEqual(["terms"])
      })

      it("g: a republish approval is bound to the published version it was created for; an unbound or stale one is refused", async () => {
        await call(ai(), "website.update_draft", { patch: { announcement: { en: "v1" } } })
        expect((await api.post(`${base()}/website/publish`, {}, H(ctx.tok_owner))).status).toBe(200)
        expect((await api.post(`${base()}/website/unpublish`, {}, H(ctx.tok_owner))).status).toBe(200)
        const legacy = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).createApprovalRequests({ tenant_id: ctx.t.id, capability: "website.republish", input: {}, preview: {}, requested_by_type: "api_client", requested_by_id: ctx.clientId, expires_at: new Date(Date.now() + 3600_000) })
        expect(JSON.stringify((await decide(legacy.id)).data)).toContain("approval_not_bound")
        expect((await row()).unpublished_at).toBeTruthy()
        const p = await call(ai(), "website.republish", {})
        expect(p.status).toBe("pending_approval")
        expect((await approvalRow(p.approval_id)).input).toMatchObject({ if_published_version: 1 })
        // A newer version goes live in between: the older approval must not bring back the older one.
        await call(ai(), "website.update_draft", { patch: { announcement: { en: "v2" } } })
        expect((await api.post(`${base()}/website/publish`, {}, H(ctx.tok_owner))).status).toBe(200)
        expect((await api.post(`${base()}/website/unpublish`, {}, H(ctx.tok_owner))).status).toBe(200)
        expect(JSON.stringify((await decide(p.approval_id)).data)).toContain("snapshot_changed")
        expect((await row()).unpublished_at).toBeTruthy()
      })
    })
  },
})
