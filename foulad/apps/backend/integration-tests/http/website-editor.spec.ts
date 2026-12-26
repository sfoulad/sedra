import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { draftRevision, getSite, updateDraft } from "../../src/lib/foulad/website"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(300 * 1000)

/**
 * website.editor.apply over HTTP against Postgres, as an AI assistant (the widget's path): structured draft edits with a
 * required revision, legal notices protected, concurrent saves never overwrite each other, nothing is published.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Website section editor", () => {
      const ctx: Record<string, any> = {}
      async function assistant(tenantId: string, role: string, scopes = ["storefront:read", "storefront:write"]) {
        const c = getContainer()
        const s = generateSecret("fos_ai")
        const client = await (c.resolve(TENANT_MODULE) as any).createApiClients({ name: "AI", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes } })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: tenantId, actor_type: "api_client", actor_id: client.id, role })
        return { headers: { authorization: `Bearer ${s.token}` }, validateStatus: () => true }
      }
      const inv = (auth: any, input: any, extra: any = {}) => api.post(`/sedra/agent/invoke/website.editor.apply`, { tenant: "editco", input, idempotency_key: crypto.randomUUID(), ...extra }, auth)
      async function ownerToken(tenantId: string) {
        const c = getContainer()
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "owner@editco.test" }] } as any })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: tenantId, actor_type: "user", actor_id: result[0].id, role: "owner" })
        const tok = ((await issueSession(c, result[0].id, "email", "iPhone")) as any).access_token
        return { headers: { authorization: `Bearer ${tok}` }, validateStatus: () => true }
      }
      const site = () => getSite(getContainer(), ctx.t.id)
      const rev = async () => draftRevision((await site()).draft)

      beforeEach(async () => {
        const c = getContainer()
        const a = await provisionTenant(c, { handle: "editco", name: "Edit Co" })
        const b = await provisionTenant(c, { handle: "otheredit", name: "Other Co" })
        Object.assign(ctx, { t: a.tenant, t2: b.tenant })
        // Website Studio is off by default: this suite's business is a listed synthetic test business.
        await (c.resolve(TENANT_MODULE) as any).updateTenants({ id: a.tenant.id, settings: { ...(a.tenant.settings ?? {}), test_business: true } })
        process.env.WEBSITE_STUDIO_QA_BUSINESSES = "editco"
        const s = await getSite(c, a.tenant.id)
        await updateDraft(c, a.tenant.id, {
          home: { sections: [{ type: "hero", title: { en: "Hello", ar: "مرحبا" } }, { type: "contact" }] },
          navigation: { ...s.draft.navigation, footer: [{ label: { en: "Privacy", ar: "الخصوصية" }, href: "/pages/privacy" }] },
          pages: [{ slug: "privacy", title: { en: "Privacy", ar: "الخصوصية" }, sections: [{ type: "text", body: { en: "We keep it safe.", ar: "نحفظها." } }] }],
        })
        ctx.AI = await assistant(a.tenant.id, "manager")
      })

      afterEach(() => { delete process.env.WEBSITE_STUDIO_QA_BUSINESSES })

      it("is refused while the Studio is off for the business, and the draft is untouched", async () => {
        delete process.env.WEBSITE_STUDIO_QA_BUSINESSES
        const before: any = (await site()).draft
        const r = await inv(ctx.AI, { if_revision: await rev(), operations: [{ op: "move", id: before.home.sections[1].id, index: 0 }] })
        expect(r.data.error.details.reason).toBe("website_studio_disabled")
        expect((await site()).draft).toEqual(before)
      })

      it("edits the draft, returns what undo needs, and never publishes", async () => {
        const before: any = (await site()).draft
        const input = { if_revision: await rev(), operations: [{ op: "add", section: { type: "text", title: { en: "Story", ar: "قصتنا" }, body: { en: "Since 2020.", ar: "منذ ٢٠٢٠." } }, index: 1 }, { op: "move", id: before.home.sections[1].id, index: 0 }] }
        const dry = await inv(ctx.AI, input, { dry_run: true })
        expect(dry.data.status).toBe("dry_run")
        expect((await site()).draft).toEqual(before)
        const done = await inv(ctx.AI, input)
        expect(done.data.status).toBe("success")
        expect(done.data.data.draft.home.sections.map((s: any) => s.type)).toEqual(["contact", "hero", "text"])
        expect(done.data.data.changed_keys).toEqual(["home"])
        expect((await site()).published).toBeFalsy()
        const undo = await inv(ctx.AI, { if_revision: done.data.data.draft_revision, operations: [{ op: "restore", content: done.data.data.previous }] })
        expect(undo.data.data.draft.home).toEqual(before.home)
      })

      it("holds editor writes to the same content rules as every other write path", async () => {
        const before: any = (await site()).draft
        const r = await inv(ctx.AI, { if_revision: await rev(), operations: [{ op: "add", section: { type: "image_banner", image_url: "https://elsewhere.example/p.png" }, index: 0 }] })
        expect(r.data.error.details.reason).toBe("draft_validation_failed")
        expect((await site()).draft).toEqual(before)
      })

      it("requires the current revision", async () => {
        const id = ((await site()).draft as any).home.sections[0].id
        const missing = await inv(ctx.AI, { operations: [{ op: "remove", id }] })
        expect(missing.status).toBe(400)
        const stale = await inv(ctx.AI, { if_revision: "0000000000000000", operations: [{ op: "remove", id }] })
        expect(stale.status).toBe(409)
        expect(stale.data.error.details.reason).toBe("revision_conflict")
      })

      it("two saves from the same revision: one wins, one gets revision_conflict", async () => {
        for (let round = 0; round < 3; round++) {
          const c = getContainer()
          const revision = await rev()
          const r = await Promise.allSettled(["a", "b", "c", "d"].map((x) => updateDraft(c, ctx.t.id, { announcement: { en: `${round}${x}` } }, undefined, revision)))
          expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1)
          for (const x of r) if (x.status === "rejected") expect((x.reason as any).details?.reason).toBe("revision_conflict")
        }
      })

      it("Apple app, ChatGPT and Claude editing at once: a stale revision is refused on every path, and saves without one do not drop each other", async () => {
        const c = getContainer()
        const claude = await assistant(ctx.t.id, "manager")
        const agent = (auth: any, cap: string, input: any) => api.post(`/sedra/agent/invoke/${cap}`, { tenant: "editco", input, idempotency_key: crypto.randomUUID() }, auth)
        const owner = await ownerToken(ctx.t.id)
        const apple = (body: any) => api.post(`/sedra/app/businesses/editco/website/draft`, body, owner)
        const revision = await rev()
        const first = await agent(ctx.AI, "website.update_draft", { if_revision: revision, patch: { announcement: { en: "ChatGPT", ar: "أ" } } })
        expect(first.data.status).toBe("success")
        expect((await apple({ if_revision: revision, seo: { title: { en: "Apple" } } })).status).toBe(409)
        const id = ((await site()).draft as any).home.sections[0].id
        expect((await inv(claude, { if_revision: revision, operations: [{ op: "set_hidden", id, hidden: true }] })).status).toBe(409)

        for (let round = 0; round < 3; round++) {
          const all = await Promise.all([
            apple({ seo: { title: { en: `Apple ${round}` } } }),
            agent(ctx.AI, "website.update_draft", { patch: { announcement: { en: `ChatGPT ${round}`, ar: "أ" } } }),
            agent(claude, "website.update_draft", { patch: { footer: { text: { en: `Claude ${round}`, ar: "ك" }, show_locations: true } } }),
          ])
          expect(all.map((r) => r.status)).toEqual([200, 200, 200])
          const draft: any = (await site()).draft
          expect([draft.seo.title.en, draft.announcement.en, draft.footer.text.en]).toEqual([`Apple ${round}`, `ChatGPT ${round}`, `Claude ${round}`])
        }
        expect((await getSite(c, ctx.t.id)).published).toBeFalsy()
      })

      it("keeps legal notices and refuses invalid sections without writing", async () => {
        const before: any = (await site()).draft
        const revision = await rev()
        for (const op of [{ op: "set_navigation", footer: [] }, { op: "restore", content: { pages: [] } }, { op: "set_hidden", id: before.pages[0].sections[0].id, hidden: true }]) {
          const r = await inv(ctx.AI, { if_revision: revision, operations: [op] })
          expect(r.status).toBe(400)
          expect(r.data.error.details.reason).toBe("essential_element")
        }
        const bad = await inv(ctx.AI, { if_revision: revision, operations: [{ op: "add", section: { type: "text", body: { en: "<script>alert(1)</script>" } } }] })
        expect(bad.data.error.details.reason).toBe("draft_validation_failed")
        const foreign = await inv(ctx.AI, { if_revision: revision, operations: [{ op: "add", section: { type: "product_collection", product_ids: ["prod_not_mine"] } }] })
        expect(foreign.data.error.details.reason).toBe("draft_validation_failed")
        expect((await site()).draft).toEqual(before)
      })

      it("checks content and links for a signed-in person too, not only for assistants", async () => {
        const owner = await ownerToken(ctx.t.id)
        const before: any = (await site()).draft
        const revision = await rev()
        const run = (op: any) => api.post(`/sedra/app/invoke/website.editor.apply`, { tenant: "editco", input: { if_revision: revision, operations: [op] }, idempotency_key: crypto.randomUUID() }, owner)
        const unsafe = await run({ op: "add", section: { type: "text", body: { en: "<script>alert(1)</script>" } } })
        expect(unsafe.data.error.details.reason).toBe("draft_validation_failed")
        const sneaky = await run({ op: "set_navigation", header: [{ label: { en: "Sale" }, href: "//evil.example" }] })
        expect(sneaky.data.error.details.reason).toBe("link_not_allowed")
        expect((await site()).draft).toEqual(before)
      })

      it("keeps the Website Studio security rules (#510) on the editor path: tokens, legal links, approval binding, library images", async () => {
        const c = getContainer()
        const err = (r: any) => (r.data?.error?.details?.issues ?? []).map((x: any) => x.code)
        const heroId = ((await site()).draft as any).home.sections[0].id
        const text = (en: string) => ({ if_revision: "", operations: [{ op: "update", id: heroId, set: { title: { en } } }] })
        // An AI client may not write profile tokens, and nobody may write any other template syntax.
        for (const t of ["Welcome to {{trading_name}}", "{{unknown}}", "{{ constructor }}"]) {
          const r = await inv(ctx.AI, { ...text(t), if_revision: await rev() })
          expect([r.status, err(r)]).toEqual([400, expect.arrayContaining(["unsafe_template"])])
        }
        const person = await ownerToken(ctx.t.id)
        const invP = (auth: any, input: any) => api.post(`/sedra/app/invoke/website.editor.apply`, { tenant: "editco", input, idempotency_key: crypto.randomUUID() }, auth)
        const okPerson = await invP(person, { ...text("Welcome to {{trading_name}}"), if_revision: await rev() })
        expect(okPerson.data.status).toBe("success")
        const bad = await invP(person, { ...text("{{unknown}}"), if_revision: await rev() })
        expect([bad.status, err(bad)]).toEqual([400, expect.arrayContaining(["unsafe_template"])])
        // An image outside the media library is refused for everyone.
        const img = await invP(person, { if_revision: await rev(), operations: [{ op: "add", section: { type: "image_banner", image_url: "https://attacker.example/t.png" } }] })
        expect([img.status, err(img)]).toEqual([400, expect.arrayContaining(["url_not_in_media_library"])])
        // The platform terms and privacy links are part of every draft, whatever the navigation edit says.
        const nav = await invP(person, { if_revision: await rev(), operations: [{ op: "set_navigation", header: [{ label: { en: "Shop" }, href: "/products" }] }] })
        expect(nav.data.status).toBe("success")
        const hrefs = ((await site()).draft as any).navigation.footer.map((x: any) => x.href)
        expect(hrefs).toEqual(expect.arrayContaining(["https://sedra.one/terms", "https://sedra.one/privacy"]))
        // A pending publish approval is voided by an editor save (WS-02).
        const pub = await api.post(`/sedra/agent/invoke/website.publish`, { tenant: "editco", input: {}, idempotency_key: crypto.randomUUID() }, ctx.AI)
        expect(pub.data.status).toBe("pending_approval")
        const ok = await invP(person, { if_revision: await rev(), operations: [{ op: "set_hidden", id: heroId, hidden: false }, { op: "update", id: heroId, set: { subtitle: { en: "Edited after the proposal" } } }] })
        expect(ok.data.status).toBe("success")
        const row = (await (c.resolve(AGENT_GOVERNANCE_MODULE) as any).listApprovalRequests({ id: pub.data.approval_id }, { take: 1 }))[0]
        expect(row.status).toBe("expired")
      })

      it("refuses viewers, read-only scope and another business", async () => {
        const input = { if_revision: await rev(), operations: [{ op: "remove", id: ((await site()).draft as any).home.sections[0].id }] }
        expect((await inv(await assistant(ctx.t.id, "viewer"), input)).status).toBe(403)
        expect((await inv(await assistant(ctx.t.id, "manager", ["storefront:read"]), input)).status).toBe(403)
        expect([403, 404]).toContain((await inv(await assistant(ctx.t2.id, "manager"), input)).status)
        expect(await rev()).toBe(input.if_revision)
      })
    })
  },
})
