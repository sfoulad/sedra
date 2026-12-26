import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { ONBOARDING_MODULE } from "../../src/modules/onboarding"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { decideApproval, invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { adminDecide } from "../../src/lib/foulad/onboarding/verification"
import { getSite, publicSite, publish, updateDraft, writeSiteJson } from "../../src/lib/foulad/website"
import { referencedUrls } from "../../src/lib/foulad/media-library"

jest.setTimeout(240 * 1000)

/**
 * Central business profile on real Postgres: viewer read, manager public identity, owner-only legal identity,
 * assistant proposals (legal identity approved by the owner only), provenance and verification status (verified only
 * from the verification flow), tenant isolation, storefront and legal page resolution, audit rows, and the earlier
 * POST profile { industry } contract.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("business profile (business.profile.get / .update)", () => {
      let shop: any
      let other: any
      let aiToken: string
      let ids: { owner: string; manager: string; viewer: string; otherOwner: string }
      const person = (id: string, memberships: Record<string, any>) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships })
      const owner = () => person(ids.owner, { [shop.tenant.id]: "owner" })
      const manager = () => person(ids.manager, { [shop.tenant.id]: "manager" })
      const viewer = () => person(ids.viewer, { [shop.tenant.id]: "viewer" })
      const otherOwner = () => person(ids.otherOwner, { [other.tenant.id]: "owner" })
      const run = (actor: any, capability: string, input: any, opts: { dry_run?: boolean; tenant?: string } = {}) =>
        invokeCapability(getContainer(), actor, { capability, tenant: opts.tenant ?? "bp-shop", input, idempotency_key: `it-bp-${crypto.randomUUID()}`, dry_run: opts.dry_run }, { channel: "app" }) as Promise<any>
      const ai = (capability: string, input: any, tenant = "bp-shop") =>
        api.post(`/sedra/agent/invoke/${capability}`, { tenant, input, idempotency_key: crypto.randomUUID() }, { headers: { authorization: `Bearer ${aiToken}` }, validateStatus: () => true })
      const asset = async (tenantId: string, name: string) =>
        (await getContainer().resolve(WEBSITE_MODULE).createMediaAssets({ tenant_id: tenantId, sha256: crypto.randomBytes(32).toString("hex"), url: `https://media.sedra.one/media/${tenantId}/${name}-o.png`, content_type: "image/png", bytes: 10, total_bytes: 10 })).id as string

      beforeEach(async () => {
        const c = getContainer()
        shop = await provisionTenant(c, { handle: "bp-shop", name: "BP Shop", settings: { test_business: true, name_ar: "متجر بي" } } as any)
        other = await provisionTenant(c, { handle: "bp-other", name: "BP Other", settings: { test_business: true } } as any)
        const mk = async (email: string) => ((await createUsersWorkflow(c).run({ input: { users: [{ email }] } as any })).result as any)[0].id as string
        ids = { owner: await mk(`bp-owner-${crypto.randomUUID()}@example.test`), manager: await mk(`bp-mgr-${crypto.randomUUID()}@example.test`), viewer: await mk(`bp-view-${crypto.randomUUID()}@example.test`), otherOwner: await mk(`bp-oo-${crypto.randomUUID()}@example.test`) }
        const svc: any = c.resolve(TENANT_MODULE)
        await svc.createTenantMembers([
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: ids.owner, role: "owner" },
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: ids.manager, role: "manager" },
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: ids.viewer, role: "viewer" },
          { tenant_id: other.tenant.id, actor_type: "user", actor_id: ids.otherOwner, role: "owner" },
        ])
        const s = generateSecret("fos_ai")
        const client = await svc.createApiClients({ name: "bp-agent", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES.filter((x) => x !== "payments:sensitive") } })
        await svc.createTenantMembers({ tenant_id: shop.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        aiToken = s.token
      })

      it("viewer reads an empty profile (nothing required); manager sets public identity; values are unverified with provenance; audited", async () => {
        const empty = await run(viewer(), "business.profile.get", {})
        expect(empty.ok).toBe(true)
        expect(empty.data).toMatchObject({ trading_name: { value: { en: "BP Shop", ar: "متجر بي" }, source: "business_name" }, legal_name: { status: "missing" }, completeness: { blocks_selling: false } })
        const denied = await run(viewer(), "business.profile.update", { contact: { phone: "+97317000001" } })
        expect(denied.error.code).toBe("tenant_forbidden")

        const dry = await run(manager(), "business.profile.update", { contact: { phone: "+97317000001" } }, { dry_run: true })
        expect(dry).toMatchObject({ ok: true, status: "dry_run", data: { preview: { will_change: ["contact.phone"], values_are_verified: false } } })
        expect((await run(viewer(), "business.profile.get", {})).data.contact.phone.status).toBe("missing") // dry run wrote nothing

        const logo = await asset(shop.tenant.id, "logo")
        const r = await run(manager(), "business.profile.update", { contact: { phone: "+97317000001", email: "Hello@BP.example" }, opening_hours: { en: "Sat-Thu 9-21" }, logo: { asset_id: logo }, social: [{ network: "instagram", url: "https://instagram.com/bp" }] })
        expect(r.ok).toBe(true)
        expect(r.data.profile.contact.email).toMatchObject({ value: "hello@bp.example", status: "unverified", source: "merchant" })
        expect(r.data.profile.logo.value).toEqual({ asset_id: logo, url: `https://media.sedra.one/media/${shop.tenant.id}/logo-o.png` })
        expect(r.data.changed).toEqual(["contact.phone", "contact.email", "opening_hours", "logo", "social"])
        // Clearing a social link replaces the list (no JSON merge leftovers); null clears a field.
        const cleared = await run(manager(), "business.profile.update", { social: null, contact: { phone: null } })
        expect(cleared.data.profile.social.status).toBe("missing")
        expect(cleared.data.profile.contact.phone.status).toBe("missing")
        expect(cleared.data.profile.contact.email.value).toBe("hello@bp.example")
        // The logo stays "in use" for media cleanup.
        expect(await referencedUrls(getContainer(), shop.tenant.id)).toContain(`${shop.tenant.id}/logo-o.png`)

        const logs = await getContainer().resolve(AGENT_GOVERNANCE_MODULE).listAuditLogs({ tenant_id: shop.tenant.id, capability: "business.profile.update" }, { take: 20 })
        expect(logs.map((l: any) => l.status).sort()).toEqual(["denied", "dry_run", "success", "success"])
        expect(logs.find((l: any) => l.status === "success" && l.actor_id === ids.manager)).toBeTruthy()
      })

      it("legal identity: owner only (people); never verified by an edit", async () => {
        const m = await run(manager(), "business.profile.update", { legal_name: { en: "BP Shop W.L.L." } })
        expect(m).toMatchObject({ ok: false, error: { code: "forbidden", details: { reason: "owner_only" } } })
        const mi = await run(manager(), "business.profile.update", { industry: "retail" as any })
        expect(mi.ok).toBe(false)
        const o = await run(owner(), "business.profile.update", { legal_name: { en: "BP Shop W.L.L.", ar: "بي ذ.م.م" }, legal_entity_type: "wll", cr_number: "12345", cr_branch: "1", registered_address: { en: "Building 1, Road 2, Manama" } })
        expect(o.ok).toBe(true)
        for (const k of ["legal_name", "legal_entity_type", "cr_number", "cr_branch", "registered_address"]) expect(o.data.profile[k]).toMatchObject({ status: "unverified", source: "merchant" })
        expect(o.data.profile.verification.verified).toBe(false)
      })

      it("assistant: public identity is a proposal (nothing changes) a manager can approve; legal identity only with the owner's approval", async () => {
        const read = await ai("business.profile.get", {})
        expect(read.status).toBe(200)
        expect(read.data.meta.untrusted_content).toBe(true)

        const p = await ai("business.profile.update", { contact: { whatsapp: "+97336000000" } })
        expect(p.data).toMatchObject({ ok: true, status: "pending_approval" })
        expect((await run(owner(), "business.profile.get", {})).data.contact.whatsapp.status).toBe("missing")
        const ok = await decideApproval(getContainer(), manager(), p.data.approval_id, "approve")
        expect(ok.status).toBe("executed")
        const after = (await run(owner(), "business.profile.get", {})).data.contact.whatsapp
        expect(after).toMatchObject({ value: "+97336000000", status: "unverified", source: "assistant_proposal" })

        const legal = await ai("business.profile.update", { cr_number: "77777" })
        expect(legal.data.status).toBe("pending_approval")
        const byManager: any = await decideApproval(getContainer(), manager(), legal.data.approval_id, "approve")
        expect(byManager.status).toBe("failed")
        expect(byManager.result.error.details.reason).toBe("owner_approval_required")
        expect((await run(owner(), "business.profile.get", {})).data.cr_number.status).toBe("missing")

        const legal2 = await ai("business.profile.update", { cr_number: "77777" })
        const byOwner: any = await decideApproval(getContainer(), owner(), legal2.data.approval_id, "approve")
        expect(byOwner.status).toBe("executed")
        const cr = (await run(owner(), "business.profile.get", {})).data.cr_number
        expect(cr).toMatchObject({ value: "77777", status: "unverified", source: "assistant_proposal" })
        const row = await getContainer().resolve("foulad_business").listBusinessProfiles({ tenant_id: shop.tenant.id })
        expect((row[0].provenance as any).cr_number).toMatchObject({ approval_id: legal2.data.approval_id, approved_by: ids.owner, updated_by: { type: "api_client" } })
      })

      it("verified only through business verification; the verified identity survives later unreviewed edits and lapses on suspension", async () => {
        const c = getContainer()
        await run(owner(), "business.profile.update", { cr_number: "99999" })
        const ob: any = c.resolve(ONBOARDING_MODULE)
        await ob.createBusinessVerifications({ tenant_id: shop.tenant.id, status: "under_review", country_code: "bh", registration_number: "12345", branch_number: "2", legal_name_en: "BP Shop W.L.L.", legal_name_ar: "بي ذ.م.م", legal_entity_type: "wll" })
        const admin = { type: "user" as const, id: "user_it_bp_admin", scopes: "*" as const, platformAdmin: true, memberships: {} }
        await adminDecide(c, admin, shop.tenant.id, { decision: "approve", reason: "checked", licence_expires_at: new Date(Date.now() + 200 * 864e5).toISOString() })
        const v = (await run(viewer(), "business.profile.get", {})).data
        expect(v.cr_number).toMatchObject({ value: "12345", status: "verified", source: "business_verification", unverified_value: "99999" })
        expect(v.legal_name).toMatchObject({ value: { en: "BP Shop W.L.L.", ar: "بي ذ.م.م" }, status: "verified" })
        expect(v.cr_branch.value).toBe("2")
        expect(v.verification).toMatchObject({ status: "verified", verified: true })
        // A later edit of the verification row (not re-verified) never becomes verified in the profile.
        const [row] = await ob.listBusinessVerifications({ tenant_id: shop.tenant.id })
        await ob.updateBusinessVerifications({ id: row.id, registration_number: "55555" })
        expect((await run(viewer(), "business.profile.get", {})).data.cr_number.value).toBe("12345")
        await adminDecide(c, admin, shop.tenant.id, { decision: "suspend", reason: "test" })
        expect((await run(viewer(), "business.profile.get", {})).data.cr_number).toMatchObject({ value: "99999", status: "unverified" })
        await run(owner(), "business.profile.update", { cr_number: null })
        expect((await run(viewer(), "business.profile.get", {})).data.cr_number).toMatchObject({ value: "12345", status: "lapsed" })
      })

      it("tenant isolation: another business's owner can neither read nor write; another business's image is refused", async () => {
        await run(owner(), "business.profile.update", { contact: { email: "private@bp.example" } })
        const r = await run(otherOwner(), "business.profile.get", {})
        expect(r).toMatchObject({ ok: false, error: { code: "tenant_forbidden" } })
        const w = await run(otherOwner(), "business.profile.update", { contact: { email: "x@y.example" } })
        expect(w.ok).toBe(false)
        const foreign = await asset(other.tenant.id, "foreign")
        const f = await run(owner(), "business.profile.update", { logo: { asset_id: foreign } })
        expect(f).toMatchObject({ ok: false, error: { details: { reason: "asset_not_found" } } })
        const mine = await run(otherOwner(), "business.profile.get", {}, { tenant: "bp-other" })
        expect(mine.data.contact.email.status).toBe("missing")
        expect(await getContainer().resolve("foulad_business").listBusinessProfiles({ tenant_id: other.tenant.id })).toEqual([])
      })

      it("storefront: profile contact and logo win over the website's, tokens resolve on legal pages, nothing is written to the site", async () => {
        const c = getContainer()
        await getSite(c, shop.tenant.id)
        await updateDraft(c, shop.tenant.id, {
          contact: { phone: "+97311111111", address: { en: "Website address" } },
          footer: { text: { en: "© {{legal_name}} · CR {{cr_number}}" }, show_locations: true },
          pages: [{ slug: "terms", title: { en: "Terms" }, sections: [{ type: "text", body: { en: "Seller: {{legal_name}}, CR {{cr_number}}. Email {{contact_email}}.", ar: "البائع: {{legal_name}}" } }] }],
        } as any)
        await publish(c, shop.tenant.id, "user_it", "it", false)
        // The publishing safeguards refuse any template syntax other than the approved profile tokens, so a token the platform does
        // not know ({{unknown}}) can only be on a site stored before that rule. Seed it the way the studio specs seed legacy
        // configurations (bypassing the write path); the storefront must still leave it as literal text.
        const stored = await getSite(c, shop.tenant.id)
        const legacy = JSON.parse(JSON.stringify(stored.published))
        legacy.pages[0].sections[0].body.en += " {{unknown}}"
        await writeSiteJson(c, stored.id, { published: legacy })
        const before: any = await publicSite(c, shop.tenant.id)
        expect(before.config.contact.phone).toBe("+97311111111") // empty profile: the website's own contact
        expect(before.business).toMatchObject({ legal_name: null, legal_identity_verified: false })

        expect(before.config.branding.store_name).toEqual(before.business.trading_name) // the website's own name is the fallback
        await run(owner(), "business.profile.update", { trading_name: { en: "BP Profile", ar: "بي ملف" }, legal_name: { en: "BP Shop W.L.L.", ar: "بي ذ.م.م" }, cr_number: "12345", contact: { phone: "+97317000001", email: "hello@bp.example" } })
        const s: any = await publicSite(c, shop.tenant.id)
        expect(s.config.contact).toMatchObject({ phone: "+97317000001", email: "hello@bp.example", address: { en: "Website address" } })
        expect(s.config.footer.text.en).toBe("© BP Shop W.L.L. · CR 12345")
        expect(s.config.branding.store_name).toEqual({ en: "BP Profile", ar: "بي ملف" })
        expect(s.config.pages[0].sections[0].body).toEqual({ en: "Seller: BP Shop W.L.L., CR 12345. Email hello@bp.example. {{unknown}}", ar: "البائع: بي ذ.م.م" })
        expect(s.business).toMatchObject({ cr_number: "12345", legal_name: { en: "BP Shop W.L.L." }, contact: { phone: "+97317000001" } })
        const site = await getSite(c, shop.tenant.id)
        expect(JSON.stringify(site.published)).toContain("{{legal_name}}")
        expect(site.published.contact.phone).toBe("+97311111111")
      })

      it("HTTP: GET/POST profile; the earlier { industry } body keeps working (owner) and is refused for a manager", async () => {
        const c = getContainer()
        const tok = { owner: (await issueSession(c, ids.owner, "email")).access_token, manager: (await issueSession(c, ids.manager, "email")).access_token }
        const h = (t: string) => ({ headers: { authorization: `Bearer ${t}` }, validateStatus: () => true })
        const ind = await api.post("/sedra/app/businesses/bp-shop/profile", { industry: null }, h(tok.owner))
        expect(ind.status).toBe(200)
        expect(ind.data).toMatchObject({ tenant_id: shop.tenant.id, industry: null })
        expect((await api.post("/sedra/app/businesses/bp-shop/profile", { industry: null }, h(tok.manager))).status).toBe(403)
        const up = await api.post("/sedra/app/businesses/bp-shop/profile", { contact: { email: "team@bp.example" } }, h(tok.manager))
        expect(up.status).toBe(200)
        const g = await api.get("/sedra/app/businesses/bp-shop/profile", h(tok.manager))
        expect(g.status).toBe(200)
        expect(g.data.contact.email.value).toBe("team@bp.example")
      })
    })
  },
})
