import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { invoke } from "../../src/lib/foulad/pipeline"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"

jest.setTimeout(240 * 1000)

/**
 * Apple Foundation Models contract, Core side (spec D7, docs/contracts/apple-fm.md), on real Postgres through the app
 * routes: generation schema, validate (writes nothing), AI-assisted draft save (validated, attributed, still only an
 * approval to publish), the device tool list, routing, and on-device telemetry counted apart from cloud usage with no
 * text stored. Two test businesses; nothing crosses between them.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Apple Foundation Models contract", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const base = (t: any) => `/sedra/app/businesses/${t.handle}`
      const user = async (email: string) => (await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })).result[0].id as string
      const siteRow = async (tenantId: string) => (await (getContainer().resolve(WEBSITE_MODULE) as any).listWebsites({ tenant_id: tenantId }, { take: 1 }))[0]

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        ctx.t = (await provisionTenant(c, { handle: "fmshop", name: "FM Shop", settings: { test_business: true } })).tenant
        ctx.t2 = (await provisionTenant(c, { handle: "fmother", name: "FM Other", settings: { test_business: true } })).tenant
        ctx.owner = await user("owner@fmshop.test")
        ctx.operator = await user("operator@fmshop.test")
        await tenants.createTenantMembers([
          { tenant_id: ctx.t.id, actor_type: "user", actor_id: ctx.owner, role: "owner" },
          { tenant_id: ctx.t.id, actor_type: "user", actor_id: ctx.operator, role: "operator" },
        ])
        ctx.tok = (await issueSession(c, ctx.owner, "email")).access_token
        ctx.opTok = (await issueSession(c, ctx.operator, "email")).access_token
        // One media library image of each business.
        const web: any = c.resolve(WEBSITE_MODULE)
        ctx.media = await web.createMediaAssets({ tenant_id: ctx.t.id, sha256: "a".repeat(64), url: "https://media.sedra.one/media/fmshop/uploads/a.jpg", content_type: "image/jpeg", bytes: 10, total_bytes: 10 })
        ctx.foreignMedia = await web.createMediaAssets({ tenant_id: ctx.t2.id, sha256: "b".repeat(64), url: "https://media.sedra.one/media/fmother/uploads/b.jpg", content_type: "image/jpeg", bytes: 10, total_bytes: 10 })
        // Read the website once (creates the default draft, as the app does), so hashes can be compared.
        expect((await api.get(`${base(ctx.t)}/website`, H(ctx.tok))).status).toBe(200)
      })

      it("generation schema: JSON Schemas for each target, images by media id only", async () => {
        const r = await api.get(`/sedra/app/website/generation-schema?target=section&section_type=image_banner&theme_id=retail`, H(ctx.tok))
        expect(r.status).toBe(200)
        expect(r.data).toMatchObject({ generation_version: 1, target: "section", section_type: "image_banner", theme: { id: "retail", manifest_version: 1 }, on_device_locales: ["en"] })
        expect(r.data.approx_tokens).toBeLessThanOrEqual(1500)
        expect(JSON.stringify(r.data.schema)).not.toContain("image_url")
        const noType = await api.get(`/sedra/app/website/generation-schema?target=section`, H(ctx.tok))
        expect([noType.status, noType.data.error.details.reason]).toEqual([400, "section_type_required"])
        const legacy = await api.get(`/foulad/app/website/generation-schema?target=campaign_overlay`, H(ctx.tok))
        expect(legacy.status).toBe(200)
        expect((await api.get(`/sedra/app/website/generation-schema?theme_id=nope`, H(ctx.tok))).status).toBe(400)
      })

      it("validate writes nothing; invalid patches get JSON-pointer issues; foreign media and products are refused", async () => {
        const before = await siteRow(ctx.t.id)
        const ok = await api.post(`${base(ctx.t)}/website/validate`, { patch: { home: { sections: [{ type: "hero", title: { en: "Fresh picks" }, image_media_id: ctx.media.id }, { type: "product_collection", limit: 8 }] } }, assisted_by: "on_device" }, H(ctx.tok))
        expect(ok.status).toBe(200)
        expect(ok.data).toMatchObject({ valid: true, revision_matches: true })
        expect(ok.data.normalized_patch.home.sections[0].image_url).toBe(ctx.media.url)

        const bad = await api.post(`${base(ctx.t)}/website/validate`, { patch: { announcement: { en: "<script>alert(1)</script>" }, home: { sections: [{ type: "hero", title: { en: "x" }, image_media_id: ctx.foreignMedia.id }] } }, assisted_by: "on_device" }, H(ctx.tok))
        expect(bad.data.valid).toBe(false)
        expect(bad.data.normalized_patch).toBeNull()
        expect(bad.data.issues).toEqual([{ pointer: "/announcement/en", code: "unsafe_markup", message: expect.any(String) }])

        const foreign = await api.post(`${base(ctx.t)}/website/validate`, { patch: { home: { sections: [{ type: "hero", title: { en: "x" }, image_media_id: ctx.foreignMedia.id }] } } }, H(ctx.tok))
        expect(foreign.data.issues.map((i: any) => i.code)).toEqual(["unknown_media"])

        const after = await siteRow(ctx.t.id)
        expect(JSON.stringify(after.draft)).toBe(JSON.stringify(before.draft))
        expect(new Date(after.updated_at).getTime()).toBe(new Date(before.updated_at).getTime())
        // The operator role may not validate (manager), and another business is not reachable.
        expect((await api.post(`${base(ctx.t)}/website/validate`, { patch: {} }, H(ctx.opTok))).status).toBe(403)
        expect((await api.post(`${base(ctx.t2)}/website/validate`, { patch: {} }, H(ctx.tok))).status).toBe(403)
      })

      it("a valid AI patch saved through update_draft is attributed and publishes only through the existing approval", async () => {
        const v = await api.post(`${base(ctx.t)}/website/validate`, { patch: { home: { sections: [{ type: "hero", title: { en: "Fresh picks" }, image_media_id: ctx.media.id }] } }, assisted_by: "on_device" }, H(ctx.tok))
        const rev = v.data.draft_revision
        const saved = await api.post(`${base(ctx.t)}/website/draft`, { ...v.data.normalized_patch, if_revision: rev, assisted_by: "on_device" }, H(ctx.tok))
        expect(saved.status).toBe(200)
        const row = await siteRow(ctx.t.id)
        expect(row.draft_changed_by).toMatchObject({ assisted_by: "on_device", channel: "app" })
        expect(row.published_version || 0).toBe(0)
        // An invalid AI draft is refused by the draft route itself.
        const refused = await api.post(`${base(ctx.t)}/website/draft`, { announcement: { en: "<b>x</b>" }, assisted_by: "on_device" }, H(ctx.tok))
        expect(refused.status).toBe(400)
        expect(refused.data.error.details.reason).toBe("draft_validation_failed")
        // An AI assistant asking to publish only creates an approval.
        const ai = { type: "api_client" as const, id: "cl_fm_ai", scopes: "*" as const, platformAdmin: false, memberships: { [ctx.t.id]: "manager" as const } }
        const pub: any = await invoke(getContainer(), ai, { capability: "website.publish", tenant: ctx.t.id, input: {}, idempotency_key: "fm-publish-0001" }, { channel: "mcp" })
        expect(pub.status).toBe("pending_approval")
        // An API client cannot skip validation by declaring "manual": it is validated as AI and recorded as cloud.
        const skip: any = await invoke(getContainer(), ai, { capability: "website.update_draft", tenant: ctx.t.id, input: { patch: { contact: { phone: "+97300000000" } }, assisted_by: "manual" }, idempotency_key: "fm-skip-000001" }, { channel: "mcp" })
        expect(skip.ok).toBe(false)
        expect(skip.error.details).toMatchObject({ reason: "draft_validation_failed", issues: [expect.objectContaining({ code: "profile_owned_key" })] })
        const okAi: any = await invoke(getContainer(), ai, { capability: "website.update_draft", tenant: ctx.t.id, input: { patch: { announcement: { en: "New arrivals" } }, assisted_by: "manual" }, idempotency_key: "fm-skip-000002" }, { channel: "mcp" })
        expect(okAi.ok).toBe(true)
        expect((await siteRow(ctx.t.id)).draft_changed_by).toMatchObject({ assisted_by: "cloud", type: "ai_assistant" })
        expect((await siteRow(ctx.t.id)).published_version || 0).toBe(0)
      })

      it("website editing contract: AI edits presentation in the draft, one validation outcome, content.update goes through the draft", async () => {
        const ai = { type: "api_client" as const, id: "cl_edit_ai", scopes: "*" as const, platformAdmin: false, memberships: { [ctx.t.id]: "manager" as const } }
        const call = async (capability: string, input: any, key: string, extra: any = {}): Promise<any> => invoke(getContainer(), ai, { capability, tenant: ctx.t.id, input, idempotency_key: key, ...extra }, { channel: "mcp" })
        const draft0 = (await siteRow(ctx.t.id)).draft
        const patch = {
          branding: { colors: { primary: "#0B3D2E" }, radius: "14px", motion: "subtle" },
          navigation: { header: [{ label: { en: "Shop" }, href: "/products" }], footer: [] },
          announcement: { en: "Free delivery this week" },
          home: { sections: Array.from({ length: 10 }, (_, i) => ({ type: "text", body: { en: `Block ${i}` } })) },
        }
        // Dry run and validate agree, and an advisory overrun is a warning.
        const dry: any = await call("website.update_draft", { patch }, "edit-dry-000001", { dry_run: true })
        const val: any = await call("website.validate_draft", { patch }, "edit-val-000001")
        const pv = dry.preview ?? dry.data?.preview ?? dry
        const vv = val.data ?? val
        expect(pv.valid).toBe(true)
        expect(vv.valid).toBe(true)
        expect(pv.issues).toEqual(vv.issues)
        expect(pv.warnings).toEqual(vv.warnings)
        expect(pv.warnings.map((w: any) => w.code)).toContain("too_many_items")
        expect(pv.validation.valid).toBe(pv.valid)
        // Applied directly in one call, persisted in the draft, nothing live.
        const saved: any = await call("website.update_draft", { patch }, "edit-save-00001")
        expect(saved.ok).toBe(true)
        const row = await siteRow(ctx.t.id)
        expect(row.draft.branding.colors.primary).toBe("#0B3D2E")
        expect(row.draft.branding.store_name).toEqual(draft0.branding.store_name)
        expect(row.draft.navigation.header[0].href).toBe("/products")
        expect(row.published_version || 0).toBe(0)
        // Mandatory violations are errors, in dry run and in the write: bad contrast, external link, profile-owned contact.
        for (const [i, bad] of [{ branding: { colors: { text: "#CCCCCC" } } }, { navigation: { header: [{ label: { en: "X" }, href: "https://evil.example" }], footer: [] } }, { contact: { phone: "+97300000000" } }].entries()) {
          const d: any = await call("website.update_draft", { patch: bad }, `edit-bad-dry-0${i}`, { dry_run: true })
          const p = d.preview ?? d.data?.preview ?? d
          expect(p.valid).toBe(false)
          expect(p.issues.length).toBeGreaterThan(0)
          const w: any = await call("website.update_draft", { patch: bad }, `edit-bad-wr-00${i}`)
          expect(w.ok).toBe(false)
          expect(w.error.details.reason).toBe("draft_validation_failed")
        }
        // storefront.content.update (deprecated) writes the draft, never the live tenant content.
        const tenants: any = getContainer().resolve(TENANT_MODULE)
        const before = await tenants.retrieveTenant(ctx.t.id)
        const cu: any = await call("storefront.content.update", { announcement: { en: "From the old tool" }, theme_tokens: { accent: "#8A5A00" } }, "edit-cu-000001")
        expect(cu.ok).toBe(true)
        const after = await tenants.retrieveTenant(ctx.t.id)
        expect(after.content).toEqual(before.content)
        expect(after.theme).toEqual(before.theme)
        expect((await siteRow(ctx.t.id)).draft.announcement).toEqual({ en: "From the old tool" })
        expect((await siteRow(ctx.t.id)).draft.branding.colors.accent).toBe("#8A5A00")
        const lowContrast: any = await call("storefront.content.update", { theme_tokens: { text: "#DDDDDD" } }, "edit-cu-000002")
        expect(lowContrast.ok).toBe(false)
        expect((await tenants.retrieveTenant(ctx.t.id)).theme).toEqual(before.theme)
        // Publishing is still an approval; website.schema carries the contract.
        const pub: any = await call("website.publish", {}, "edit-pub-000001")
        expect(pub.status).toBe("pending_approval")
        const sch: any = await call("website.schema", { part: "contract" }, "edit-sch-000001")
        const ec = (sch.data ?? sch).editing_contract
        expect(ec.codes.contrast_insufficient.severity).toBe("error")
        expect(ec.codes.too_many_items.severity).toBe("warning")
      })

      it("device tools are read-only and scoped to the person; routing sends Arabic on real businesses to templates", async () => {
        const tools = await api.get(`${base(ctx.t)}/ai/device-tools`, H(ctx.tok))
        expect(tools.status).toBe(200)
        const names = tools.data.tools.map((t: any) => t.capability)
        expect(tools.data.max_tool_calls_per_session).toBe(5)
        expect(names).toEqual(expect.arrayContaining(["catalog.products.search", "inventory.levels.list", "delivery.options.list", "tenant.config.get"]))
        for (const n of names) expect(n).not.toMatch(/^(customers|orders|finance|payments)\./)
        expect((await api.get(`${base(ctx.t2)}/ai/device-tools`, H(ctx.tok))).status).toBe(403)
        const en = await api.get(`${base(ctx.t)}/ai/routing?task=copy&locale=en&device_model=available`, H(ctx.tok))
        expect(en.data).toMatchObject({ path: "on_device", uses_cloud_credits: false })
        const ar = await api.get(`${base(ctx.t)}/ai/routing?task=copy&locale=ar&device_model=available&cloud_requested=true`, H(ctx.tok))
        expect(ar.data).toMatchObject({ path: "deterministic", method: "curated_template", cloud: { eligible: false } })
        const sched = await api.get(`${base(ctx.t)}/ai/routing?task=pricing&locale=en`, H(ctx.tok))
        expect(sched.data).toMatchObject({ path: "deterministic", method: "core" })
      })

      it("telemetry: counted apart from cloud usage, no text stored, idempotent, operator or above", async () => {
        const events = [{ task: "copy", locale: "en", outcome: "validated", latency_ms: 850, model: "available" }, { task: "copy", locale: "en", outcome: "validated", latency_ms: 900, model: "available", count: 2 }, { task: "site_draft", locale: "ar", outcome: "fallback_template", latency_ms: 20, model: "unsupported_locale" }]
        const r = await api.post(`${base(ctx.t)}/ai/device-usage`, { events, idempotency_key: "fm-usage-000001" }, H(ctx.opTok))
        expect(r.status).toBe(200)
        expect(r.data).toMatchObject({ recorded: 4, provider: "apple_on_device" })
        const replay = await api.post(`${base(ctx.t)}/ai/device-usage`, { events, idempotency_key: "fm-usage-000001" }, H(ctx.opTok))
        expect(replay.status).toBe(200)
        await api.post(`${base(ctx.t)}/ai/device-usage`, { events: [events[0]], idempotency_key: "fm-usage-000002" }, H(ctx.tok))
        const text = await api.post(`${base(ctx.t)}/ai/device-usage`, { events: [{ ...events[0], prompt: "Write my homepage" }], idempotency_key: "fm-usage-000003" }, H(ctx.tok))
        expect(text.status).toBe(400)
        const noKey = await api.post(`${base(ctx.t)}/ai/device-usage`, { events: [events[0]] }, H(ctx.tok))
        expect([noKey.status, noKey.data.error.details.reason]).toEqual([400, "idempotency_key_required"])
        // The Idempotency-Key header works too.
        const hdr = await api.post(`${base(ctx.t)}/ai/device-usage`, { events: [{ ...events[0], input_tokens: 800, output_tokens: 200 }] }, { headers: { authorization: `Bearer ${ctx.tok}`, "idempotency-key": "fm-usage-hdr-0001" }, validateStatus: () => true })
        expect(hdr.status).toBe(200)

        const s = await api.get(`${base(ctx.t)}/ai/device-usage`, H(ctx.tok))
        expect(s.data).toMatchObject({ provider: "apple_on_device", total: 6, input_tokens: 800, output_tokens: 200, by_task: { copy: 5, site_draft: 1 }, by_locale: { en: 5, ar: 1 } })
        const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const { rows } = await pg.raw(`select * from foulad_ai_device_usage where tenant_id = ?`, [ctx.t.id])
        expect(rows).toHaveLength(2)
        expect(JSON.stringify(rows)).not.toMatch(/homepage|Write/)
        // Separate from the cloud ledger: no cloud run rows, and the other business sees nothing.
        expect((await pg.raw(`select count(*)::int as n from foulad_ai_run where tenant_id = ?`, [ctx.t.id])).rows[0].n).toBe(0)
        expect((await api.get(`${base(ctx.t2)}/ai/device-usage`, H(ctx.tok))).status).toBe(403)
      })
    })
  },
})
