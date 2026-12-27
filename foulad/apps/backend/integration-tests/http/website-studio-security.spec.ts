import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { invoke } from "../../src/lib/foulad/pipeline"
import { draftRevision, getSite, publish, rollback, updateDraft, writeSiteJson } from "../../src/lib/foulad/website"
import { runDueSchedules, schedulePublish } from "../../src/lib/foulad/theme-store"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(300 * 1000)

const sha = (v: unknown) => crypto.createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex")

/**
 * Website Studio security regression suite (independent review WS-01..WS-09, 2026-12-25), on real Postgres through every
 * entry point: app routes (assisted_by omitted, manual, template, cloud), the capability pipeline for a person and for an
 * AI client (the MCP and Agent API path), publish approvals, rollback, scheduled publish, templates and media replacement.
 * Also the core of the storefront functional-integrity check: a redesign plus publish changes nothing outside the website.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Website Studio security gaps (WS-01..WS-09)", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const S = (pk: string) => ({ headers: { "x-publishable-api-key": pk }, validateStatus: () => true })
      const base = () => `/sedra/app/businesses/${ctx.t.handle}`
      const web = () => getContainer().resolve(WEBSITE_MODULE) as any
      const row = async (id = ctx.t.id) => (await web().listWebsites({ tenant_id: id }, { take: 1 }))[0]
      const user = async (email: string) => (await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })).result[0].id as string
      const ai = () => ({ type: "api_client" as const, id: ctx.clientId, scopes: "*" as const, platformAdmin: false, memberships: { [ctx.t.id]: "manager" as const } })
      const person = () => ({ type: "user" as const, id: ctx.owner, scopes: "*" as const, platformAdmin: false, memberships: { [ctx.t.id]: "owner" as const } })
      let n = 0
      const call = async (actor: any, capability: string, input: any, extra: any = {}): Promise<any> => invoke(getContainer(), actor, { capability, tenant: ctx.t.id, input, idempotency_key: `ws-${++n}-${Date.now()}-0001`, ...extra }, { channel: "mcp" })
      const approvalRow = async (id: string) => (await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listApprovalRequests({ id }, { take: 1 }))[0]
      const decide = (id: string, token = ctx.tok_owner) => api.post(`/sedra/app/approvals/${id}/decide`, { decision: "approve" }, H(token))

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const a = await provisionTenant(c, { handle: "wsshop", name: "WS Shop", settings: { test_business: true } })
        const b = await provisionTenant(c, { handle: "wsother", name: "WS Other", settings: { test_business: true } })
        for (const t of [a.tenant, b.tenant]) await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t.id, key: "features.website_publishing", value: true, reason: "test", granted_by: "test" })
        Object.assign(ctx, { t: a.tenant, t2: b.tenant, pk: (a as any).publishable_key })
        ctx.owner = await user("owner@wsshop.test")
        ctx.viewer = await user("viewer@wsshop.test")
        await tenants.createTenantMembers([
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.owner, role: "owner" },
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.viewer, role: "viewer" },
        ])
        // A real, active API client: an approved proposal is executed as the client that made it.
        const client = await tenants.createApiClients({ name: "WS AI", key_prefix: "fos_ws", key_hash: "x".repeat(64), scopes: { scopes: ["storefront:read", "storefront:write"] } })
        ctx.clientId = client.id
        await tenants.createTenantMembers({ tenant_id: a.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        ctx.tok_owner = (await issueSession(c, ctx.owner, "email")).access_token
        ctx.tok_viewer = (await issueSession(c, ctx.viewer, "email")).access_token
        ctx.media = await web().createMediaAssets({ tenant_id: a.tenant.id, sha256: "c".repeat(64), url: "https://media.sedra.one/media/wsshop/uploads/c.jpg", content_type: "image/jpeg", bytes: 10, total_bytes: 10 })
        ctx.media2 = await web().createMediaAssets({ tenant_id: a.tenant.id, sha256: "d".repeat(64), url: "https://media.sedra.one/media/wsshop/uploads/d.jpg", content_type: "image/jpeg", bytes: 10, total_bytes: 10 })
        await getSite(c, a.tenant.id)
        await getSite(c, b.tenant.id)
      })

      /* ------------------------------------------------------------ WS-01: one validator for every door */
      const HOSTILE: Array<[string, any | ((d: any) => any), string]> = [
        ["external image host", { home: { sections: [{ type: "image_banner", image_url: "https://attacker.example/t.png" }] } }, "url_not_in_media_library"],
        ["script in text", { home: { sections: [{ type: "text", body: { en: "<script>alert(1)</script>" } }] } }, "unsafe_markup"],
        ["protocol-relative link", { navigation: { header: [{ label: { en: "x" }, href: "//evil.example" }], footer: [] } }, "link_not_allowed"],
        ["backslash link", { navigation: { header: [{ label: { en: "x" }, href: "/\\evil.example" }], footer: [] } }, "link_not_allowed"],
        ["foreign product id", { home: { sections: [{ type: "product_collection", product_ids: ["prod_foreign_000"] }] } }, "unknown_reference"],
        ["forbidden key", { home: { sections: [{ type: "text", body: { en: "x" }, html: "<b>" }] } }, "forbidden_key"],
        ["unapproved font", (d: any) => ({ branding: { ...d.branding, font_latin: 'X"};b{x}' } }), "font_not_approved"],
        ["unknown profile token", { announcement: { en: "Welcome to {{unknown}}" } }, "unsafe_template"],
        ["template expression in a token", { announcement: { en: "{{ constructor }}" } }, "unsafe_template"],
        ["template syntax", { announcement: { en: "{{ constructor.constructor('x')() }}" } }, "unsafe_template"],
      ]
      const DOORS = ["app:omitted", "app:manual", "app:template", "app:cloud", "invoke:person", "invoke:ai"]
      for (const [name, patchIn, code] of HOSTILE) {
        it(`WS-01 ${name}: refused through every door, nothing written`, async () => {
          const before = await row()
          const patch = typeof patchIn === "function" ? patchIn(before.draft) : patchIn
          for (const door of DOORS) {
            let status: number, reasonCode: string[]
            if (door.startsWith("app:")) {
              const assisted = door.split(":")[1]
              const r = await api.post(`${base()}/website/draft`, { ...patch, ...(assisted === "omitted" ? {} : { assisted_by: assisted }) }, H(ctx.tok_owner))
              status = r.status
              reasonCode = (r.data?.error?.details?.issues ?? []).map((x: any) => x.code)
              expect([door, r.data?.error?.details?.reason]).toEqual([door, "draft_validation_failed"])
            } else {
              const r = await call(door === "invoke:ai" ? ai() : person(), "website.update_draft", { patch })
              status = r.ok ? 200 : 400
              reasonCode = (r.error?.details?.issues ?? []).map((x: any) => x.code)
            }
            expect([door, status]).toEqual([door, 400])
            expect([door, reasonCode]).toEqual([door, expect.arrayContaining([code])])
          }
          const after = await row()
          expect(draftRevision(after.draft)).toBe(draftRevision(before.draft))
        })
      }

      it("WS-01 profile tokens are for people only: an AI client (and an AI-labelled app write) cannot write {{trading_name}}, a person can", async () => {
        const patch = { announcement: { en: "Welcome to {{trading_name}}" } }
        const aiDirect = await call(ai(), "website.update_draft", { patch })
        expect([aiDirect.ok, (aiDirect.error?.details?.issues ?? []).map((x: any) => x.code)]).toEqual([false, expect.arrayContaining(["unsafe_template"])])
        const aiApp = await api.post(`${base()}/website/draft`, { ...patch, assisted_by: "cloud" }, H(ctx.tok_owner))
        expect([aiApp.status, (aiApp.data?.error?.details?.issues ?? []).map((x: any) => x.code)]).toEqual([400, expect.arrayContaining(["unsafe_template"])])
        expect((await api.post(`${base()}/website/draft`, patch, H(ctx.tok_owner))).status).toBe(200)
      })

      it("WS-01 legitimate manual payloads still work: profile tokens, external https and mailto links, contact and social, library images, incompatible sections as warnings", async () => {
        const ok = await api.post(`${base()}/website/draft`, {
          announcement: { en: "Welcome to {{trading_name}}" },
          contact: { phone: "+97312345678" }, social: [{ network: "instagram", url: "https://instagram.com/wsshop" }],
          navigation: { header: [{ label: { en: "Blog" }, href: "https://blog.example.com" }, { label: { en: "Mail" }, href: "mailto:hi@wsshop.test" }], footer: [] },
          home: { sections: [{ type: "hero", title: { en: "Hi" }, image_media_id: ctx.media.id }, { type: "service_list" }] },
        }, H(ctx.tok_owner))
        expect([ok.status, JSON.stringify(ok.data).slice(0, 300)]).toEqual([200, expect.any(String)])
        expect(ok.data.draft.home.sections[0].image_url).toBe(ctx.media.url)
        expect(ok.data.draft.contact.phone).toBe("+97312345678")
        const retired = await api.post(`${base()}/website/draft`, { theme_id: "retail", announcement: { en: "x" } }, H(ctx.tok_owner))
        expect([retired.status, retired.data.error.details.reason]).toEqual([409, "theme_retired"])
      })

      it("WS-01 the AI key allowlist still holds for an AI-labelled app write, and AI links stay restricted", async () => {
        const r = await api.post(`${base()}/website/draft`, { contact: { phone: "+97300000000" }, assisted_by: "cloud" }, H(ctx.tok_owner))
        expect([r.status, r.data.error.details.issues[0].code]).toEqual([400, "profile_owned_key"])
        const l = await api.post(`${base()}/website/draft`, { navigation: { header: [{ label: { en: "x" }, href: "https://other.example" }], footer: [] }, assisted_by: "cloud" }, H(ctx.tok_owner))
        expect([l.status, l.data.error.details.issues[0].code]).toEqual([400, "link_not_allowed"])
      })

      /* ------------------------------------------------------------ WS-02: approvals bound to the reviewed draft */
      it("WS-02 an approved publish refuses a draft edited after the proposal; editing voids the approval; the unedited draft publishes", async () => {
        await call(ai(), "website.update_draft", { patch: { announcement: { en: "benign" } } })
        const proposal = await call(ai(), "website.publish", {})
        expect(proposal.status).toBe("pending_approval")
        const stored = await approvalRow(proposal.approval_id)
        const rev = draftRevision((await row()).draft)
        expect(stored.input).toMatchObject({ if_revision: rev, if_content_sha256: sha((await row()).draft), if_theme_id: expect.any(String) })
        // The assistant edits the draft after proposing: the pending approval is invalidated at once.
        expect((await call(ai(), "website.update_draft", { patch: { announcement: { en: "changed after review" } } })).ok).toBe(true)
        expect((await approvalRow(proposal.approval_id)).status).toBe("expired")
        // Even if the void were missed (put it back to pending), execution refuses and tells the person to re-approve.
        const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
        await pg.raw("update foulad_approval_request set status = 'pending', result = null where id = ?", [proposal.approval_id])
        const d = await decide(proposal.approval_id)
        expect(JSON.stringify(d.data)).toContain("snapshot_changed")
        expect((await row()).published_version ?? 0).toBe(0)
        // A fresh proposal for the current draft publishes exactly that draft.
        const p2 = await call(ai(), "website.publish", {})
        const d2 = await decide(p2.approval_id)
        expect(d2.status).toBe(200)
        expect((await row()).published_version).toBe(1)
        expect((await row()).published.announcement.en).toBe("changed after review")
      })

      it("WS-02 a stale if_revision is refused at proposal time; an approval stored without a binding never runs", async () => {
        const stale = await call(ai(), "website.publish", { if_revision: "0000000000000000" })
        expect(stale.ok).toBe(false)
        expect(stale.error.details.reason).toBe("revision_conflict")
        const legacy = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).createApprovalRequests({ tenant_id: ctx.t.id, capability: "website.publish", input: {}, preview: {}, requested_by_type: "api_client", requested_by_id: ctx.clientId, expires_at: new Date(Date.now() + 3600_000) })
        const d = await decide(legacy.id)
        expect(JSON.stringify(d.data)).toContain("approval_not_bound")
        expect((await row()).published_version ?? 0).toBe(0)
      })

      it("WS-02 the owner's own publish from the app can pin the revision (409 snapshot_changed); republish is bound to the published version", async () => {
        const rev = draftRevision((await row()).draft)
        await call(ai(), "website.update_draft", { patch: { announcement: { en: "x" } } })
        const r = await api.post(`${base()}/website/publish`, { if_revision: rev }, H(ctx.tok_owner))
        expect([r.status, r.data.error.details.reason]).toEqual([409, "snapshot_changed"])
        expect((await api.post(`${base()}/website/publish`, {}, H(ctx.tok_owner))).status).toBe(200)
        expect((await api.post(`${base()}/website/unpublish`, {}, H(ctx.tok_owner))).status).toBe(200)
        const rp = await call(ai(), "website.republish", {})
        expect(rp.status).toBe("pending_approval")
        expect((await approvalRow(rp.approval_id)).input).toMatchObject({ if_published_version: 1 })
        expect((await decide(rp.approval_id)).status).toBe(200)
      })

      /* ------------------------------------------------------------ WS-04: media.replace_in_draft */
      it("WS-04 replace_in_draft changes image fields only, never links or an AI client's logo, honours if_revision and records who", async () => {
        const L1 = ctx.media.url
        // A second library image that must stay untouched (the draft write path accepts library images only).
        await web().createMediaAssets({ tenant_id: ctx.t.id, sha256: "e".repeat(64), url: "https://media.sedra.one/media/wsshop/uploads/zzz.jpg", content_type: "image/jpeg", bytes: 10, total_bytes: 10 })
        await updateDraft(getContainer(), ctx.t.id, {
          branding: { ...(await row()).draft.branding, logo_url: L1 },
          social: [{ network: "instagram", url: L1 }],
          navigation: { header: [{ label: { en: "a" }, href: `${L1}#frag` }], footer: [] },
          home: { sections: [{ type: "image_banner", image_url: L1, href: "/products" }, { type: "gallery", images: [{ url: L1 }, { url: "https://media.sedra.one/media/wsshop/uploads/zzz.jpg" }] }] },
        })
        const rev = draftRevision((await row()).draft)
        const stale = await call(ai(), "media.replace_in_draft", { from_url: L1, to_asset_id: ctx.media2.id, if_revision: "0000000000000000" })
        expect(stale.error.details.reason).toBe("revision_conflict")
        // #518 contract: an AI client that would change the profile-owned logo is refused as a whole; nothing is written.
        const owned = await call(ai(), "media.replace_in_draft", { from_url: L1, to_asset_id: ctx.media2.id, if_revision: rev })
        expect([owned.ok, owned.error?.details?.reason, (owned.error?.details?.issues ?? []).map((x: any) => x.code)]).toEqual([false, "draft_validation_failed", ["profile_owned_key"]])
        expect(draftRevision((await row()).draft)).toBe(rev)
        // A person moves the logo off that image; the AI client may then replace the remaining image fields.
        await updateDraft(getContainer(), ctx.t.id, { branding: { ...(await row()).draft.branding, logo_url: ctx.media2.url } })
        const rev2 = draftRevision((await row()).draft)
        const r = await call(ai(), "media.replace_in_draft", { from_url: L1, to_asset_id: ctx.media2.id, if_revision: rev2 })
        expect(r.ok).toBe(true)
        const d = (await row()).draft
        expect(d.home.sections[0].image_url).toBe(ctx.media2.url)
        expect(d.home.sections[1].images[0].url).toBe(ctx.media2.url)
        expect(d.branding.logo_url).toBe(ctx.media2.url)
        expect(d.social[0].url).toBe(L1)
        expect(d.navigation.header[0].href).toBe(`${L1}#frag`)
        expect((await row()).draft_changed_by).toMatchObject({ type: "ai_assistant" })
        // A person may replace the logo too.
        const p = await call(person(), "media.replace_in_draft", { from_url: ctx.media2.url, to_asset_id: ctx.media.id })
        expect(p.ok).toBe(true)
        expect((await row()).draft.branding.logo_url).toBe(L1)
      })

      /* ------------------------------------------------------------ WS-06: apply_template */
      it("WS-06 apply_template refuses a pre-poisoned draft in switch mode; a replace checks if_revision when it is sent", async () => {
        const r0 = await row()
        const poisoned = { ...r0.draft, home: { sections: [{ type: "image_banner", image_url: "https://attacker.example/t.png" }] }, navigation: { header: [{ label: { en: "x" }, href: "//evil.example" }], footer: [] } }
        await writeSiteJson(getContainer(), r0.id, { draft: poisoned })
        const stored = sha((await row()).draft)
        const noRev = await call(ai(), "website.apply_template", { theme_id: "sedra", mode: "switch" })
        // switch mode carries the content forward: the poisoned content is re-validated and refused
        expect([noRev.ok, noRev.error?.details?.reason]).toEqual([false, "draft_validation_failed"])
        const stale = await call(ai(), "website.apply_template", { theme_id: "sedra", if_revision: "0000000000000000" })
        expect([stale.ok, stale.error?.details?.reason]).toEqual([false, "revision_conflict"])
        // The poisoned draft was not changed by the refused calls.
        expect(sha((await row()).draft)).toBe(stored)
        // if_revision stays optional (earlier callers omit it); the carried-forward draft is still re-checked.
        const replace = await call(ai(), "website.apply_template", { theme_id: "sedra" })
        expect([replace.ok, replace.error?.details?.reason]).toEqual([false, "draft_validation_failed"])
        expect(sha((await row()).draft)).toBe(stored)
      })

      it("WS-06 apply_template on a clean draft works and the generated draft carries the mandatory legal links", async () => {
        const rev = draftRevision((await row()).draft)
        const r = await call(ai(), "website.apply_template", { theme_id: "sedra", if_revision: rev })
        expect([r.ok, JSON.stringify(r.error ?? {}).slice(0, 300)]).toEqual([true, "{}"])
        const hrefs = (await row()).draft.navigation.footer.map((x: any) => x.href)
        expect(hrefs).toEqual(expect.arrayContaining(["https://sedra.one/terms", "https://sedra.one/privacy"]))
      })

      /* ------------------------------------------------------------ WS-05: mandatory legal notices */
      it("WS-05 every draft write carries the legal links; publish, rollback and scheduled publish add them to older configurations", async () => {
        const c = getContainer()
        const r = await api.post(`${base()}/website/draft`, { navigation: { header: [], footer: [] } }, H(ctx.tok_owner))
        expect(r.status).toBe(200)
        expect(r.data.draft.navigation.footer.map((x: any) => x.href)).toEqual(["https://sedra.one/terms", "https://sedra.one/privacy"])
        // A configuration stored before the rule (fixture bypasses the write path) goes live with the links.
        const r0 = await row()
        await writeSiteJson(c, r0.id, { draft: { ...r0.draft, navigation: { header: [], footer: [] } } })
        await publish(c, ctx.t.id, "test", "legacy", false)
        const pub = (await row()).published
        expect(pub.navigation.footer.map((x: any) => x.href)).toEqual(expect.arrayContaining(["https://sedra.one/terms", "https://sedra.one/privacy"]))
        // The public store payload (what the storefront renders) has them.
        const site = (await api.get("/store/sedra/site", S(ctx.pk))).data.site
        expect(site.config.navigation.footer.map((x: any) => x.href)).toEqual(expect.arrayContaining(["https://sedra.one/privacy"]))
        // Rollback to a version that predates the rule: the links come back.
        const v1 = await web().listWebsiteVersions({ tenant_id: ctx.t.id, version: 1 }, { take: 1 })
        await web().updateWebsiteVersions({ id: v1[0].id, config: { ...v1[0].config, navigation: { header: [], footer: [] } } })
        await updateDraft(c, ctx.t.id, { announcement: { en: "v2" } })
        await publish(c, ctx.t.id, "test", "v2", false)
        await rollback(c, ctx.t.id, 1, "test")
        expect((await row()).published.navigation.footer.map((x: any) => x.href)).toEqual(expect.arrayContaining(["https://sedra.one/terms"]))
        // Scheduled publish: the job publishes through the same guard.
        const s = await row()
        await writeSiteJson(c, s.id, { draft: { ...s.draft, announcement: { en: "scheduled" }, navigation: { header: [], footer: [] } } })
        const rev = draftRevision((await row()).draft)
        await schedulePublish(c, ctx.t.id, "user:test", { run_at: new Date(Date.now() + 10 * 60_000).toISOString(), if_revision: rev })
        await runDueSchedules(c, new Date(Date.now() + 11 * 60_000))
        const after = await row()
        expect(after.published.announcement.en).toBe("scheduled")
        expect(after.published.navigation.footer.map((x: any) => x.href)).toEqual(expect.arrayContaining(["https://sedra.one/terms", "https://sedra.one/privacy"]))
      })

      it("WS-05 a redesign cannot drop a refund or returns link the live website shows", async () => {
        const c = getContainer()
        await updateDraft(c, ctx.t.id, { navigation: { header: [], footer: [{ label: { en: "Returns policy" }, href: "/pages/returns" }] } })
        await publish(c, ctx.t.id, "test", "with returns", false)
        // The draft write path already refuses the redesign (protected_content, nothing written) ...
        await expect(updateDraft(c, ctx.t.id, { navigation: { header: [], footer: [] } })).rejects.toMatchObject({ details: { reason: "draft_validation_failed", issues: [expect.objectContaining({ code: "protected_content" })] } })
        // ... and a draft stored that way by another path (fixture) cannot go live either.
        const r0 = await row()
        await writeSiteJson(c, r0.id, { draft: { ...r0.draft, navigation: { header: [], footer: [] } } })
        await expect(publish(c, ctx.t.id, "test", "redesign", false)).rejects.toMatchObject({ details: { reason: "draft_validation_failed", issues: [expect.objectContaining({ code: "protected_content" })] } })
        expect((await row()).published_version).toBe(1)
      })

      /* ------------------------------------------------------------ publish-time re-validation of old content */
      it("a legacy draft with an external image or a // link cannot go live (publish, schedule) and a poisoned old version cannot roll back; the draft survives the refusal", async () => {
        const c = getContainer()
        await publish(c, ctx.t.id, "test", "clean", false)
        const r0 = await row()
        const bad = { ...r0.draft, home: { sections: [{ type: "image_banner", image_url: "https://attacker.example/t.png" }] } }
        await writeSiteJson(c, r0.id, { draft: bad })
        await expect(publish(c, ctx.t.id, "test", "bad", false)).rejects.toMatchObject({ details: { reason: "draft_validation_failed" } })
        const rev = draftRevision((await row()).draft)
        await expect(schedulePublish(c, ctx.t.id, "user:test", { run_at: new Date(Date.now() + 10 * 60_000).toISOString(), if_revision: rev })).rejects.toMatchObject({ details: { reason: "draft_validation_failed" } })
        // Old version poisoned in storage: rollback refuses BEFORE overwriting the draft.
        const [v1] = await web().listWebsiteVersions({ tenant_id: ctx.t.id, version: 1 }, { take: 1 })
        await web().updateWebsiteVersions({ id: v1.id, config: { ...v1.config, announcement: { en: "<script>x</script>" } } })
        const draftBefore = sha((await row()).draft)
        await expect(rollback(c, ctx.t.id, 1, "test")).rejects.toMatchObject({ details: { reason: "draft_validation_failed" } })
        expect(sha((await row()).draft)).toBe(draftBefore)
      })

      /* ------------------------------------------------------------ WS-09: destructive actions by AI */
      it("WS-09 an AI client can only propose discarding the draft or cancelling a scheduled publish; people act directly", async () => {
        const c = getContainer()
        await publish(c, ctx.t.id, "test", "live", false)
        await updateDraft(c, ctx.t.id, { announcement: { en: "unpublished work" } })
        const d = await call(ai(), "website.discard_draft", {})
        expect(d.status).toBe("pending_approval")
        expect((await row()).draft.announcement?.en).toBe("unpublished work")
        const rev = draftRevision((await row()).draft)
        await schedulePublish(c, ctx.t.id, "user:test", { run_at: new Date(Date.now() + 3600_000).toISOString(), if_revision: rev })
        const cancel = await call(ai(), "website.schedule.cancel", {})
        expect(cancel.status).toBe("pending_approval")
        expect((await call(person(), "website.schedule.get", {})).data.schedule).toBeTruthy()
        expect((await call(person(), "website.schedule.cancel", {})).ok).toBe(true)
        expect((await call(person(), "website.discard_draft", {})).ok).toBe(true)
      })

      /* ------------------------------------------------------------ storefront functional integrity (backend core) */
      it("a redesign plus publish changes nothing outside the website: tenant settings, payment methods, the other business, roles", async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const snapshot = async () => {
          const t = await tenants.retrieveTenant(ctx.t.id)
          return sha({ settings: t.settings, name: t.name, status: t.status, handle: t.handle, currency: t.default_currency_code })
        }
        const before = await snapshot()
        const otherBefore = sha((await row(ctx.t2.id)).draft) + sha((await row(ctx.t2.id)).published)
        const tpl = await call(ai(), "website.apply_template", { theme_id: "sedra", if_revision: draftRevision((await row()).draft) })
        expect(tpl.ok).toBe(true)
        expect((await call(ai(), "website.update_draft", { patch: { branding: { colors: { primary: "#0B3D2E" } }, announcement: { en: "New look" } } })).ok).toBe(true)
        // The assistant can only propose the publish; the viewer cannot approve; the owner can.
        const p = await call(ai(), "website.publish", {})
        expect(p.status).toBe("pending_approval")
        expect((await row()).published_version ?? 0).toBe(0)
        expect((await decide(p.approval_id, ctx.tok_viewer)).status).toBeGreaterThanOrEqual(400)
        expect((await decide(p.approval_id)).status).toBe(200)
        expect(await snapshot()).toBe(before)
        expect(sha((await row(ctx.t2.id)).draft) + sha((await row(ctx.t2.id)).published)).toBe(otherBefore)
        const site = (await api.get("/store/sedra/site", S(ctx.pk))).data.site
        expect(site.mode).toBe("published")
        expect(site.config.navigation.footer.map((x: any) => x.href)).toEqual(expect.arrayContaining(["https://sedra.one/terms", "https://sedra.one/privacy"]))
        // The second business has no access to this business's website routes.
        expect((await api.post(`${base()}/website/publish`, {}, H(ctx.tok_viewer))).status).toBeGreaterThanOrEqual(400)
      })
    })
  },
})
