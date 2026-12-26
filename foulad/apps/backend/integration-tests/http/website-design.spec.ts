import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { draftRevision, getSite, updateDraft } from "../../src/lib/foulad/website"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(300 * 1000)

/**
 * website.design.apply, website.contrast_check and the editor operations set_announcement and set_style over HTTP against
 * Postgres, as AI assistants (the widget's path): approved tokens only, advisory accessibility findings, the Website Studio
 * gate, concurrency, protected legal content and publication staying an approval.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Website design controls", () => {
      const ctx: Record<string, any> = {}
      async function assistant(tenantId: string, role: string, scopes = ["storefront:read", "storefront:write"]) {
        const c = getContainer()
        const s = generateSecret("fos_ai")
        const client = await (c.resolve(TENANT_MODULE) as any).createApiClients({ name: "AI", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes } })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: tenantId, actor_type: "api_client", actor_id: client.id, role })
        return { headers: { authorization: `Bearer ${s.token}` }, validateStatus: () => true }
      }
      const call = (cap: string, auth: any, input: any, extra: any = {}, tenant = "designco") => api.post(`/sedra/agent/invoke/${cap}`, { tenant, input, idempotency_key: crypto.randomUUID(), ...extra }, auth)
      async function person(tenantId: string) {
        const c = getContainer()
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: `p${crypto.randomUUID().slice(0, 6)}@designco.test` }] } as any })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: tenantId, actor_type: "user", actor_id: result[0].id, role: "owner" })
        return { headers: { authorization: `Bearer ${((await issueSession(c, result[0].id, "email", "iPhone")) as any).access_token}` }, validateStatus: () => true }
      }
      const site = () => getSite(getContainer(), ctx.t.id)
      const rev = async () => draftRevision((await site()).draft)
      const branding = async () => ((await site()).draft as any).branding

      beforeEach(async () => {
        const c = getContainer()
        const a = await provisionTenant(c, { handle: "designco", name: "Design Co" })
        const b = await provisionTenant(c, { handle: "otherdesign", name: "Other Co" })
        Object.assign(ctx, { t: a.tenant, t2: b.tenant })
        await (c.resolve(TENANT_MODULE) as any).updateTenants({ id: a.tenant.id, settings: { ...(a.tenant.settings ?? {}), test_business: true } })
        process.env.WEBSITE_STUDIO_QA_BUSINESSES = "designco"
        const s = await getSite(c, a.tenant.id)
        await updateDraft(c, a.tenant.id, {
          announcement: { en: "Welcome", ar: "أهلا" },
          home: { sections: [{ type: "hero", title: { en: "Hello", ar: "مرحبا" } }, { type: "contact" }] },
          navigation: { ...s.draft.navigation, footer: [{ label: { en: "Privacy", ar: "الخصوصية" }, href: "/pages/privacy" }] },
          pages: [{ slug: "privacy", title: { en: "Privacy", ar: "الخصوصية" }, sections: [{ type: "text", body: { en: "We keep it safe.", ar: "نحفظها." } }] }],
        })
        ctx.AI = await assistant(a.tenant.id, "manager")
      })
      afterEach(() => { delete process.env.WEBSITE_STUDIO_QA_BUSINESSES })

      it("both capabilities are refused while the Studio is off, and the draft is untouched", async () => {
        delete process.env.WEBSITE_STUDIO_QA_BUSINESSES
        const before = (await site()).draft
        const d = await call("website.design.apply", ctx.AI, { if_revision: await rev(), palette: "ocean" })
        const k = await call("website.contrast_check", ctx.AI, {})
        expect(d.data.error.details.reason).toBe("website_studio_disabled"); expect(k.data.error.details.reason).toBe("website_studio_disabled")
        expect((await site()).draft).toEqual(before)
      })

      it("applies approved tokens with advisory findings, supports dry run, and never publishes", async () => {
        const input = { if_revision: await rev(), palette: "ocean", font_latin: "Lora", font_arabic: "Cairo", radius: 16, button_style: "pill", spacing: "spacious", type_scale: "large", motion: "subtle", header: { style: "solid", sticky: true } }
        const before = (await site()).draft
        const dry = await call("website.design.apply", ctx.AI, input, { dry_run: true })
        expect(dry.data.status).toBe("dry_run"); expect((await site()).draft).toEqual(before)
        const done = await call("website.design.apply", ctx.AI, input)
        expect(done.data.status).toBe("success")
        expect(done.data.data.tokens_changed).toEqual(expect.arrayContaining(["colors", "font_latin", "radius"]))
        expect(done.data.data.accessibility).toMatchObject({ standard: "WCAG 2.2 AA", advisory: true, passed: true })
        expect(done.data.data.previous.radius).toBe(((before as any).branding).radius)
        expect(await branding()).toMatchObject({ radius: "16px", font_latin: "Lora", font_arabic: "Cairo", button_style: "pill", spacing: "spacious", colors: { primary: "#0B4F8A" } })
        expect(done.data.data.draft_revision).toBe(await rev()); expect(done.data.data.draft_revision).not.toBe(input.if_revision)
        expect((await site()).published_version ?? 0).toBe(0)
      })

      it("refuses what is outside the catalogue: nothing is written, whatever the entry point", async () => {
        const before = (await site()).draft
        for (const body of [{ font_latin: "Comic Sans" }, { font_latin: "x;}body{display:none" }, { radius: 13 }, { palette: "neon" }, { preset: "nope" }, { gradient: { from: "#111111", to: "#222222", angle: 77 } }]) {
          const r = await call("website.design.apply", ctx.AI, { if_revision: await rev(), ...body })
          expect({ body, status: r.status, code: r.data.error?.details?.issues?.[0]?.code }).toEqual({ body, status: 400, code: "token_not_approved" })
        }
        for (const body of [{ css: "body{display:none}" }, { colors: { primary: "red" } }, { header: { style: "hidden" } }, { art: "neon" }]) expect((await call("website.design.apply", ctx.AI, { if_revision: await rev(), ...body })).status).toBe(400)
        const raw = await api.post("/sedra/agent/invoke/website.design.apply", `{"tenant":"designco","idempotency_key":"${crypto.randomUUID()}","input":{"if_revision":"${await rev()}","__proto__":{"polluted":1}}}`, { ...ctx.AI, headers: { ...ctx.AI.headers, "content-type": "application/json" } })
        expect(raw.status).toBe(400); expect(({} as any).polluted).toBeUndefined()
        expect((await site()).draft).toEqual(before)
      })

      it("main behaviour that this does not change: people keep the 3:1 write floor (4.48:1 is advisory, 2.5:1 is refused); assistants keep main's 4.5:1 rule; update_draft keeps its schema", async () => {
        // an assistant is held to 4.5:1 by the existing AI rules: 4.48:1 is refused, not by anything new
        const ai = await call("website.design.apply", ctx.AI, { if_revision: await rev(), colors: { text: "#777777", muted: "#777777" } })
        expect(ai.status).toBe(400); expect(JSON.stringify(ai.data.error.details.issues)).toMatch(/contrast_insufficient/)
        // a person is held to the 3:1 floor of the content rules: 4.48:1 is written and reported as an advisory failure
        const owner = await person(ctx.t.id)
        const asPerson = (input: any, extra: any = {}) => api.post("/sedra/app/invoke/website.design.apply", { tenant: "designco", input, idempotency_key: crypto.randomUUID(), ...extra }, owner)
        const low = await asPerson({ if_revision: await rev(), colors: { text: "#777777", muted: "#777777" } })
        expect(low.data.status).toBe("success")
        expect(low.data.data.accessibility.passed).toBe(false)
        expect(low.data.data.accessibility.findings.find((f: any) => f.id === "text_on_background")).toMatchObject({ ratio: 4.48, required: 4.5, passed: false })
        const before = (await site()).draft
        const worse = await asPerson({ if_revision: await rev(), colors: { text: "#999999", muted: "#999999" } })
        expect(worse.status).toBe(400); expect(JSON.stringify(worse.data.error.details.issues)).toMatch(/contrast_insufficient/)
        expect((await site()).draft).toEqual(before)
        // the generic path keeps accepting what its schema allows (a radius step outside the catalogue): design.apply is the closed one
        const generic = await call("website.update_draft", ctx.AI, { patch: { branding: { ...(await branding()), radius: "13px" } }, if_revision: await rev() })
        expect(generic.data.status).toBe("success")
      })

      it("contrast_check is read-only: exact ratios, proposed colours, viewers can read", async () => {
        const before = (await site()).draft
        const r = await call("website.contrast_check", ctx.AI, { colors: { text: "#777777" } })
        expect(r.data.status).toBe("success")
        const d = r.data.data
        expect(d).toMatchObject({ standard: "WCAG 2.2 AA", advisory: true, passed: false, proposed: true, based_on_revision: await rev() })
        expect(d.findings.find((f: any) => f.id === "text_on_background")).toMatchObject({ ratio: 4.48, required: 4.5, passed: false, wcag: "1.4.3" })
        expect((await call("website.contrast_check", ctx.AI, {})).data.data.proposed).toBe(false)
        expect((await call("website.contrast_check", await assistant(ctx.t.id, "viewer", ["storefront:read"]), {})).status).toBe(200)
        expect((await site()).draft).toEqual(before)
      })

      it("two assistants from the same revision: exactly one design change wins, the other gets revision_conflict", async () => {
        const r0 = await rev()
        const [a, b] = await Promise.all([call("website.design.apply", ctx.AI, { if_revision: r0, palette: "forest" }), call("website.design.apply", await assistant(ctx.t.id, "manager"), { if_revision: r0, palette: "sand" })])
        expect([a.status, b.status].sort()).toEqual([200, 409])
        const loser = a.status === 409 ? a : b
        expect(loser.data.error.details).toMatchObject({ reason: "revision_conflict", current_revision: await rev() })
      })

      it("set_announcement and set_style edit the draft through website.editor.apply and return what undo needs", async () => {
        const hero = ((await site()).draft as any).home.sections[0]
        const r0 = await rev()
        const done = await call("website.editor.apply", ctx.AI, { if_revision: r0, operations: [{ op: "set_announcement", text: { en: "Sale", ar: "تخفيضات" } }, { op: "set_style", id: hero.id, style: { align: "center", animation: "fade", background: "surface" } }] })
        expect(done.data.status).toBe("success")
        expect(done.data.data.changed_keys).toEqual(["announcement", "home"])
        expect(done.data.data.previous.announcement).toEqual({ en: "Welcome", ar: "أهلا" })
        const d: any = (await site()).draft
        expect(d.announcement).toEqual({ en: "Sale", ar: "تخفيضات" }); expect(d.home.sections[0].style).toEqual({ align: "center", animation: "fade", background: "surface" })
        const undo = await call("website.editor.apply", ctx.AI, { if_revision: done.data.data.draft_revision, operations: [{ op: "restore", content: done.data.data.previous }] })
        expect(undo.data.status).toBe("success")
        const back: any = (await site()).draft
        expect(back.announcement).toEqual({ en: "Welcome", ar: "أهلا" }); expect(back.home.sections[0].style).toBeUndefined()
        const clear = await call("website.editor.apply", ctx.AI, { if_revision: await rev(), operations: [{ op: "set_announcement", text: null }] })
        expect(clear.data.status).toBe("success"); expect(((await site()).draft as any).announcement).toBeNull()
      })

      it("refuses an unapproved style value, an unknown section and a protected link, and writes nothing", async () => {
        const before = (await site()).draft
        const hero = (before as any).home.sections[0]
        const bad = await call("website.editor.apply", ctx.AI, { if_revision: await rev(), operations: [{ op: "set_style", id: hero.id, style: { animation: "spin" } }] })
        expect(bad.status).toBe(400)
        const nosec = await call("website.editor.apply", ctx.AI, { if_revision: await rev(), operations: [{ op: "set_style", id: "sec_missing", style: { align: "center" } }] })
        expect(nosec.data.error.details.reason).toBe("unknown_section")
        const css = await call("website.editor.apply", ctx.AI, { if_revision: await rev(), operations: [{ op: "set_style", id: hero.id, style: { css: "x" } }] })
        expect(css.status).toBe(400)
        const link = await call("website.editor.apply", ctx.AI, { if_revision: await rev(), operations: [{ op: "set_navigation", footer: [] }] })
        expect(link.data.error.details.reason).toBe("essential_element")
        expect((await site()).draft).toEqual(before)
      })

      it("viewers, read-only scope and another business are refused, and publish stays an approval", async () => {
        const input = { if_revision: await rev(), palette: "ocean" }
        expect((await call("website.design.apply", await assistant(ctx.t.id, "viewer"), input)).status).toBe(403)
        expect((await call("website.design.apply", await assistant(ctx.t.id, "manager", ["storefront:read"]), input)).status).toBe(403)
        expect([403, 404]).toContain((await call("website.design.apply", await assistant(ctx.t2.id, "manager"), input)).status)
        expect([403, 404]).toContain((await call("website.contrast_check", await assistant(ctx.t2.id, "manager"), {})).status)
        expect(await rev()).toBe(input.if_revision)
        await call("website.design.apply", ctx.AI, input)
        const pub = await call("website.publish", ctx.AI, { note: "go" })
        expect(pub.data.status).toBe("pending_approval")
        expect((await site()).published_version ?? 0).toBe(0)
      })
    })
  },
})
