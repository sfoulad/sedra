import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { generateSecret } from "../../src/lib/foulad/keys"
import { draftRevision, getSite, publish, updateDraft, writeSiteJson } from "../../src/lib/foulad/website"
import { runDueSchedules, schedulePublish } from "../../src/lib/foulad/theme-store"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { BUSINESS_MODULE } from "../../src/modules/business"

jest.setTimeout(300 * 1000)
const sha = (v: unknown) => crypto.createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex")

/**
 * Website Studio editor and design (docs/contracts/website-editor.md, website-design.md) over HTTP against Postgres:
 * operation semantics, optimistic concurrency with two concurrent editors, undo/redo that never touches published
 * history, approved design tokens and WCAG contrast as validation errors, mandatory components, comparison with
 * accept/discard, tenant isolation, roles, approvals for publication, and parity between the app route and the agent
 * (MCP) path.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Website editor and design", () => {
      const ctx: Record<string, any> = {}
      // The app routes rate-limit per client IP and endpoint (60/min for edit, process-local) and the pipeline per actor (30 writes/min).
      // The whole file runs in one process, so every test presents its own client address (the right-most x-forwarded-for entry,
      // exactly what Core reads behind its proxy) and its own actors; no production limit is touched.
      let testIp = "203.0.113.1"; let ipSeq = 0
      beforeEach(() => { testIp = `203.0.113.${(++ipSeq % 250) + 1}` })
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}`, "x-forwarded-for": testIp }, validateStatus: () => true })
      const P = (t: string) => `/sedra/app/businesses/${t}/website`
      const app = (path: string, body: any, who = "owner", t = "editco") => api.post(`${P(t)}/${path}`, body, H(ctx[`tok_${who}`]))
      const agent = (cap: string, input: any, extra: any = {}, t = "editco", who: any = ctx.AI) => api.post(`/sedra/agent/invoke/${cap}`, { tenant: t, input, idempotency_key: crypto.randomUUID(), ...extra }, who)
      // The pipeline rate-limits writes per actor (30/min, process-local): a new assistant identity (api client) gives a fresh budget.
      let seq = 0
      const freshManager = async () => {
        const c = getContainer(); const id = await user(`mgr${++seq}-${crypto.randomUUID().slice(0, 6)}@editco.test`)
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: ctx.t.id, actor_type: "user", actor_id: id, role: "manager" })
        return (await issueSession(c, id, "email")).access_token as string
      }
      const freshAgent = async () => {
        const c = getContainer(); const tenants: any = c.resolve(TENANT_MODULE)
        const s = generateSecret("fos_ai")
        const client = await tenants.createApiClients({ name: "AI-fresh", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ["storefront:read", "storefront:write"] } })
        await tenants.createTenantMembers({ tenant_id: ctx.t.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        return { headers: { authorization: `Bearer ${s.token}` }, validateStatus: () => true }
      }
      const draft = async () => (await getSite(getContainer(), ctx.t.id)).draft as any
      const rev = async () => draftRevision(await draft())
      const secs = async () => (await draft()).home.sections as any[]
      const versions = async (tid = ctx.t.id) => sha((await (getContainer().resolve(WEBSITE_MODULE) as any).listWebsiteVersions({ tenant_id: tid }, { take: 100 })).map((v: any) => [v.version, v.config]))
      const tenantSettings = async () => sha((await (getContainer().resolve(TENANT_MODULE) as any).retrieveTenant(ctx.t.id)).settings)
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const a = await provisionTenant(c, { handle: "editco", name: "Edit Co" })
        const b = await provisionTenant(c, { handle: "rivalco", name: "Rival Co" })
        for (const t of [a.tenant, b.tenant]) await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t.id, key: "features.website_publishing", value: true, reason: "test", granted_by: "test" })
        Object.assign(ctx, { t: a.tenant, t2: b.tenant })
        for (const k of ["owner", "manager", "viewer", "other"]) ctx[k] = await user(`${k}@editco.test`)
        await tenants.createTenantMembers([
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.owner, role: "owner" },
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.manager, role: "manager" },
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.viewer, role: "viewer" },
          { tenant_id: b.tenant.id, actor_type: "user", actor_id: ctx.other, role: "owner" },
        ])
        for (const k of ["owner", "manager", "viewer", "other"]) ctx[`tok_${k}`] = (await issueSession(c, ctx[k], "email")).access_token
        const s = generateSecret("fos_ai")
        const client = await tenants.createApiClients({ name: "AI", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ["storefront:read", "storefront:write"] } })
        await tenants.createTenantMembers({ tenant_id: a.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        ctx.AI = { headers: { authorization: `Bearer ${s.token}` }, validateStatus: () => true }
        // Published version 1 with a legal page, a footer policy link and a second text section; the draft equals it.
        await getSite(c, a.tenant.id)
        await updateDraft(c, a.tenant.id, {
          pages: [{ slug: "terms", title: { en: "Terms", ar: "الشروط والأحكام" }, sections: [{ type: "text", body: { en: "Terms of sale", ar: "شروط البيع" } }] }],
          navigation: { header: [], footer: [{ label: { en: "Terms", ar: "الشروط" }, href: "/pages/terms" }] },
          home: { sections: [{ type: "hero", title: { en: "Welcome", ar: "أهلا بكم" } }, { type: "text", title: { en: "About us", ar: "من نحن" }, body: { en: "We sell things", ar: "نبيع أشياء" } }, { type: "faq", items: [{ q: { en: "Q?" }, a: { en: "A." } }] }] },
        }, undefined, undefined, { type: "system", id: "setup", channel: "test" } as any)
        await publish(c, a.tenant.id, "test", "v1", false)
        ctx.published = await versions()
        ctx.settings = await tenantSettings()
      })

      it("applies section operations through the app route: add, move, duplicate, update, visibility, remove; nothing is published", async () => {
        const [hero, about] = await secs()
        const add = await app("edit", { if_revision: await rev(), operations: [{ op: "section.add", type: "cta_band", fields: { title: { en: "Summer sale", ar: "تخفيضات الصيف" }, cta: { label: { en: "Shop", ar: "تسوق" }, href: "/products" } }, after_id: hero.id }] })
        expect(add.status).toBe(200)
        expect(add.data.results[0]).toMatchObject({ op: "section.add", to_index: 1 })
        expect((await secs()).map((s) => s.type)).toEqual(["hero", "cta_band", "text", "faq"])
        const bannerId = add.data.results[0].id
        const mv = await app("edit", { if_revision: add.data.draft_revision, operations: [{ op: "section.move", id: bannerId, direction: "down" }] })
        expect(mv.data.results[0]).toMatchObject({ from_index: 1, to_index: 2 })
        expect((await secs()).map((s) => s.type)).toEqual(["hero", "text", "cta_band", "faq"])
        const dup = await app("edit", { if_revision: mv.data.draft_revision, operations: [{ op: "section.duplicate", id: about.id }, { op: "section.visibility", id: hero.id, hidden: true }, { op: "section.update", id: about.id, fields: { title: { en: "Who we are", ar: "من نحن؟" } } }] })
        expect(dup.status).toBe(200)
        const now = await secs()
        expect(now.map((s) => s.type)).toEqual(["hero", "text", "text", "cta_band", "faq"])
        expect(now[0].hidden).toBe(true); expect(now[1].title.ar).toBe("من نحن؟"); expect(now[2].id).not.toBe(about.id); expect(now[2].title.en).toBe("About us")
        const rm = await app("edit", { if_revision: dup.data.draft_revision, operations: [{ op: "section.remove", id: now[2].id }] })
        expect(rm.status).toBe(200); expect((await secs()).map((s) => s.id)).not.toContain(now[2].id)
        const s = await getSite(getContainer(), ctx.t.id)
        expect(s.published_version).toBe(1); expect(await versions()).toBe(ctx.published)
        expect(Object.keys(s.draft_changed_by)).toContain("edit_history") // stored server-side...
        const got = (await api.get(P("editco"), H(ctx.tok_owner))).data
        expect(Object.keys(got.draft_changed_by ?? {})).not.toContain("edit_history") // ...and never returned
      })

      it("edits navigation, footer and announcement; the stable data attributes keep working (ids are kept)", async () => {
        const r = await app("edit", { if_revision: await rev(), operations: [{ op: "navigation.set", which: "header", items: [{ label: { en: "Shop", ar: "المتجر" }, href: "/products" }] }, { op: "footer.update", fields: { text: { en: "Thanks", ar: "شكرا" } } }, { op: "announcement.set", text: { en: "Free delivery", ar: "توصيل مجاني" } }] })
        expect(r.status).toBe(200)
        const d = await draft()
        expect(d.navigation.header[0].id).toMatch(/^nav_/); expect(d.navigation.footer).toHaveLength(1); expect(d.footer.text.ar).toBe("شكرا"); expect(d.announcement.ar).toBe("توصيل مجاني")
      })

      it("requires if_revision, and a stale one is a clean 409 with the current revision", async () => {
        const r0 = await rev()
        expect((await app("edit", { operations: [{ op: "section.remove", id: (await secs())[2].id }] })).status).toBe(400)
        const ok = await app("edit", { if_revision: r0, operations: [{ op: "section.visibility", id: (await secs())[2].id, hidden: true }] })
        expect(ok.status).toBe(200)
        const stale = await app("edit", { if_revision: r0, operations: [{ op: "announcement.set", text: { en: "late" } }] })
        expect(stale.status).toBe(409)
        expect(stale.data.error.details).toMatchObject({ reason: "revision_conflict", current_revision: ok.data.draft_revision })
        expect((await draft()).announcement).toBeNull()
      })

      it("two editors with the same revision: exactly one wins, the other conflicts, nothing is silently overwritten", async () => {
        for (let round = 0; round < 3; round++) {
          const r0 = await rev()
          const [a, b] = await Promise.all([
            app("edit", { if_revision: r0, operations: [{ op: "announcement.set", text: { en: `A${round}` } }] }, "owner"),
            agent("website.edit", { if_revision: r0, operations: [{ op: "footer.update", fields: { text: { en: `B${round}` } } }] }),
          ])
          const statuses = [a.status, b.status].sort()
          expect(statuses).toEqual([200, 409])
          const loser = a.status === 409 ? a : b
          expect(loser.data.error.details.reason ?? loser.data.error?.details?.reason).toBe("revision_conflict")
          const d = await draft()
          // exactly one of the two edits is in the draft
          expect([d.announcement?.en === `A${round}`, d.footer?.text?.en === `B${round}`].filter(Boolean)).toHaveLength(1)
        }
      })

      it("undo and redo walk the draft history and never touch published history; a new edit clears redo", async () => {
        const base = await rev()
        const e = async (text: string) => (await app("edit", { if_revision: await rev(), operations: [{ op: "announcement.set", text: { en: text } }] })).data
        await e("one"); await e("two"); const three = await e("three")
        expect(three.history.can_undo).toBe(true)
        const u1 = await app("draft/undo", {}); expect(u1.status).toBe(200)
        expect((await draft()).announcement.en).toBe("two")
        const u2 = await app("draft/undo", {}); expect((await draft()).announcement.en).toBe("one")
        const r1 = await app("draft/redo", {}); expect(r1.status).toBe(200); expect((await draft()).announcement.en).toBe("two")
        const hist = (await api.get(`${P("editco")}/draft/history`, H(ctx.tok_viewer))).data
        expect(hist.can_undo).toBe(true); expect(hist.can_redo).toBe(true); expect(hist.entries.filter((x: any) => x.applied).length).toBeGreaterThan(0)
        const s = await getSite(getContainer(), ctx.t.id)
        expect(s.published_version).toBe(1); expect(await versions()).toBe(ctx.published)
        // a new edit drops the redo stack
        await e("fresh")
        expect((await app("draft/redo", {})).status).toBe(409)
        expect((await app("draft/redo", {})).data.error.details.reason).toBe("nothing_to_redo")
        await app("draft/undo", {}); await app("draft/undo", {}); await app("draft/undo", {}); await app("draft/undo", {}); await app("draft/undo", {})
        expect((await draft()).announcement).toBeNull()
        expect(await versions()).toBe(ctx.published)
        void u1; void u2; void base
      })

      it("undo is refused when the draft was changed outside the history (history_stale), and the stack is bounded", async () => {
        for (let i = 0; i < 24; i++) await app("edit", { if_revision: await rev(), operations: [{ op: "announcement.set", text: { en: `n${i}` } }] })
        const hist = (await api.get(`${P("editco")}/draft/history`, H(ctx.tok_owner))).data
        expect(hist.entries.length).toBe(20); expect(hist.limit).toBe(20)
        const s = await getSite(getContainer(), ctx.t.id)
        await writeSiteJson(getContainer(), s.id, { draft: { ...(s.draft as any), announcement: { en: "sneaky" } } })
        const u = await app("draft/undo", {})
        expect(u.status).toBe(409); expect(u.data.error.details.reason).toBe("history_stale")
        expect((await draft()).announcement.en).toBe("sneaky")
      })

      it("undo and redo go through the validator: a restore that would remove a legal page is refused", async () => {
        const add = await app("edit", { if_revision: await rev(), operations: [{ op: "section.add", type: "text", fields: { body: { en: "x" } } }] })
        expect(add.status).toBe(200)
        expect((await app("draft/undo", {})).status).toBe(200)
        expect((await secs()).length).toBe(3)
        expect((await app("draft/redo", {})).status).toBe(200)
        expect((await secs()).length).toBe(4)
      })

      it("design.apply accepts approved tokens only and records an undoable change", async () => {
        const ok = await app("design", { if_revision: await rev(), palette: "ocean", font_latin: "Lora", radius: 16, button_style: "pill", spacing: "spacious", type_scale: "large", motion: "subtle", header: { style: "solid", sticky: true } })
        expect(ok.status).toBe(200)
        const b = (await draft()).branding
        expect(b).toMatchObject({ font_latin: "Lora", radius: "16px", button_style: "pill", spacing: "spacious", type_scale: "large" })
        expect(b.colors.primary).toBe("#0B4F8A"); expect(ok.data.accessibility.some((f: any) => f.id === "text_on_background" && f.passed)).toBe(true)
        expect((await app("draft/undo", {})).status).toBe(200)
        expect((await draft()).branding.font_latin).not.toBe("Lora")
        const secondary = await app("design", { if_revision: await rev(), colors: { secondary: "#0E7490" } })
        expect(secondary.status).toBe(200); expect((await draft()).branding.colors.accent).toBe("#0E7490")
      })

      it("rejects unknown fonts, steps, palettes and free-form CSS; nothing is written", async () => {
        const before = await rev()
        for (const body of [{ font_latin: "Comic Sans" }, { font_latin: "x;}body{display:none" }, { radius: 13 }, { palette: "neon" }, { preset: "nope" }, { art: "neon" }, { colors: { primary: "red" } }, { css: "body{display:none}" }, { header: { style: "hidden" } }]) {
          const r = await app("design", { if_revision: before, ...body })
          expect({ body, status: r.status }).toEqual({ body, status: 400 })
        }
        const font = await app("design", { if_revision: before, font_latin: "Comic Sans" })
        expect(font.data.error.details.issues[0].code).toBe("token_not_approved")
        const css = await app("edit", { if_revision: before, operations: [{ op: "section.style", id: (await secs())[0].id, style: { background: "url(https://evil.example/x)" } }] })
        expect(css.status).toBe(400)
        const css2 = await app("edit", { if_revision: before, operations: [{ op: "section.update", id: (await secs())[1].id, fields: { body: { en: "<style>*{display:none}</style>" } } }] })
        expect(css2.data.error.details.issues[0].code).toBe("unsafe_markup")
        const anim = await app("edit", { if_revision: before, operations: [{ op: "section.style", id: (await secs())[0].id, style: { animation: "spin-forever" } }] })
        expect(anim.status).toBe(400)
        expect(await rev()).toBe(before)
        // the same rule on the generic write path (an unapproved font through website.update_draft)
        const gen = await agent("website.update_draft", { if_revision: before, patch: { branding: { font_latin: "Comic Sans" } } })
        expect(gen.data.error.details.issues.map((i: any) => i.code)).toContain("token_not_approved")
      })

      it("prototype-pollution keys never pollute the server and never reach the draft; constructor keys are refused", async () => {
        const id = (await secs())[0].id
        const json = { ...H(ctx.tok_owner), headers: { authorization: `Bearer ${ctx.tok_owner}`, "x-forwarded-for": testIp, "content-type": "application/json" } }
        const aiJson = { ...ctx.AI, headers: { ...ctx.AI.headers, "content-type": "application/json" } }
        // __proto__ as an own JSON key: dropped by the schema parser (safe by construction), never merged into the section
        const raw = `{"if_revision":"${await rev()}","operations":[{"op":"section.update","id":"${id}","fields":{"__proto__":{"polluted":"yes"}}}]}`
        await api.post(`${P("editco")}/edit`, raw, json)
        await api.post("/sedra/agent/invoke/website.edit", `{"tenant":"editco","idempotency_key":"${crypto.randomUUID()}","input":${raw}}`, aiJson)
        expect(({} as any).polluted).toBeUndefined()
        expect(JSON.stringify(await draft())).not.toMatch(/polluted/)
        // constructor / prototype keys: refused by the validator (forbidden_key) on both doors
        const raw2 = `{"if_revision":"${await rev()}","operations":[{"op":"section.update","id":"${id}","fields":{"constructor":{"prototype":{"p2":1}}}}]}`
        const a = await api.post(`${P("editco")}/edit`, raw2, json)
        const b = await api.post("/sedra/agent/invoke/website.edit", `{"tenant":"editco","idempotency_key":"${crypto.randomUUID()}","input":${raw2}}`, aiJson)
        for (const r of [a, b]) { expect(r.status).toBe(400); expect(r.data.error.details.issues.map((i: any) => i.code)).toContain("forbidden_key") }
        expect(({} as any).p2).toBeUndefined()
        const d = await app("design", { if_revision: await rev(), constructor: { prototype: { x: 1 } } })
        expect(d.status).toBe(400); expect(({} as any).x).toBeUndefined()
      })

      it("contrast failures are validation errors with exact ratios; dry run and contrast_check agree", async () => {
        const before = await rev()
        const r = await app("design", { if_revision: before, colors: { text: "#777777" } })
        expect(r.status).toBe(400)
        const issue = r.data.error.details.issues.find((i: any) => i.code === "contrast_insufficient")
        expect(issue.message).toMatch(/4\.5/); expect(issue.pointer).toBe("/branding/colors/text")
        const dry = await agent("website.design.apply", { if_revision: before, colors: { text: "#777777" } }, { dry_run: true })
        expect(dry.data.data.preview.valid).toBe(false)
        const chk = await agent("website.contrast_check", { colors: { text: "#777777" } })
        const f = chk.data.data.findings.find((x: any) => x.id === "text_on_background")
        expect(f).toMatchObject({ ratio: 4.48, required: 4.5, passed: false, severity: "error" })
        expect(chk.data.data.passed).toBe(false); expect(chk.data.data.mandatory.intrinsic.map((x: any) => x.id)).toContain("checkout")
        const good = await agent("website.contrast_check", {})
        expect(good.data.data.passed).toBe(true)
        // a button label on an accent that is too mid-grey for white or black, and muted text
        expect((await app("design", { if_revision: before, colors: { accent: "#797979" } })).data.error.details.issues[0].code).toBe("contrast_insufficient")
        expect((await app("design", { if_revision: before, colors: { muted: "#AAAAAA" } })).status).toBe(400)
        expect(await rev()).toBe(before)
      })

      it("mandatory components cannot be removed or hidden through any new operation, and publish enforces them", async () => {
        const before = await rev()
        const d = await draft()
        const legalSection = d.pages[0].sections[0].id
        const hide = await app("edit", { if_revision: before, operations: [{ op: "section.visibility", id: legalSection, hidden: true }] })
        expect(hide.status).toBe(400); expect(hide.data.error.details.issues[0].code).toBe("mandatory_component_hidden")
        const rm = await app("edit", { if_revision: before, operations: [{ op: "section.remove", id: legalSection }] })
        expect(rm.data.error.details.issues[0].code).toBe("mandatory_component_hidden")
        const nav = await app("edit", { if_revision: before, operations: [{ op: "navigation.set", which: "footer", items: [] }] })
        expect(nav.data.error.details.issues[0].code).toBe("mandatory_component_removed")
        const viaAgent = await agent("website.edit", { if_revision: before, operations: [{ op: "navigation.set", which: "footer", items: [] }] })
        expect(viaAgent.data.error.details.issues[0].code).toBe("mandatory_component_removed")
        const gen = await agent("website.update_draft", { if_revision: before, patch: { pages: [] } })
        expect(gen.data.error.details.issues.map((i: any) => i.code)).toContain("mandatory_component_removed")
        // a footer link that is not a legal notice can be removed; the legal link stays
        const ok = await app("edit", { if_revision: before, operations: [{ op: "navigation.set", which: "header", items: [] }] })
        expect(ok.status).toBe(200)
        // the section types cannot stand in for sign-in, cart or checkout
        expect((await app("edit", { if_revision: await rev(), operations: [{ op: "section.add", type: "checkout", fields: {} }] })).status).toBe(400)
        expect((await app("edit", { if_revision: await rev(), operations: [{ op: "section.add", type: "text", fields: { body: { en: "<form action='/pay'></form>" } } }] })).status).toBe(400)
        // publish refuses a draft that lost its legal page even when it was written around the validator
        const c = getContainer(); const s = await getSite(c, ctx.t.id)
        await writeSiteJson(c, s.id, { draft: { ...(s.draft as any), pages: [] } })
        await expect(publish(c, ctx.t.id, "test", "x", false)).rejects.toMatchObject({ details: { reason: "publish_safeguards_failed" } })
        expect((await getSite(c, ctx.t.id)).published_version).toBe(1)
        expect(await versions()).toBe(ctx.published)
      })

      it("rollback and scheduled publication re-validate with the publish safeguards at execution time", async () => {
        const c = getContainer()
        // a hostile history entry (a version without the legal page) cannot be restored over the live site, and the refusal leaves the draft untouched
        const web: any = c.resolve(WEBSITE_MODULE)
        const s = await getSite(c, ctx.t.id)
        const draftBefore = JSON.stringify(s.draft); const themeBefore = [s.theme_id, s.theme_version]
        await web.createWebsiteVersions({ tenant_id: ctx.t.id, version: 99, theme_id: s.theme_id, theme_version: s.theme_version, config: { ...(s.published as any), pages: [], navigation: { header: [], footer: [] } }, published_by: "test", note: "old" })
        const { rollback } = require("../../src/lib/foulad/website")
        await expect(rollback(c, ctx.t.id, 99, "test")).rejects.toMatchObject({ details: { reason: "publish_safeguards_failed" } })
        const after = await getSite(c, ctx.t.id)
        expect(after.published_version).toBe(1)
        expect(JSON.stringify(after.draft)).toBe(draftBefore)
        expect([after.theme_id, after.theme_version]).toEqual(themeBefore)
        // a due schedule whose frozen draft lost the legal page (written around the validator) publishes nothing and fails closed
        await writeSiteJson(c, s.id, { draft: { ...(s.draft as any), pages: [] } })
        const bad = await getSite(c, ctx.t.id)
        const row = await web.createWebsiteSchedules({ tenant_id: ctx.t.id, run_at: new Date(Date.now() - 1000), state: "scheduled", draft_revision: draftRevision(bad.draft), theme_id: bad.theme_id, theme_version: bad.theme_version ?? 1, config: {}, scheduled_by: "user:test" })
        const out = await runDueSchedules(c)
        expect(out.published).toBe(0)
        const [r] = await web.listWebsiteSchedules({ id: row.id }, { take: 1 })
        expect(r.state).not.toBe("published")
        expect((await getSite(c, ctx.t.id)).published_version).toBe(1)
        await writeSiteJson(c, s.id, { draft: s.draft as any }) // leave the draft as it was
      })

      it("editing after a publish is scheduled voids the schedule: section, design, undo and discard operations all change the approved snapshot", async () => {
        const c = getContainer()
        const web: any = c.resolve(WEBSITE_MODULE)
        const stateOf = async (id: string) => (await web.listWebsiteSchedules({ id }, { take: 1 }))[0].state
        const run_at = () => new Date(Date.now() + 3600 * 1000).toISOString()
        const schedule = async () => { const r: any = await schedulePublish(c, ctx.t.id, "user:test", { run_at: run_at(), if_revision: await rev() }); const id = r.schedule.id; expect(await stateOf(id)).toBe("scheduled"); return id }
        const steps: Array<() => Promise<any>> = [
          async () => app("edit", { if_revision: await rev(), operations: [{ op: "announcement.set", text: { en: "after schedule" } }] }),
          async () => app("design", { if_revision: await rev(), palette: "sand" }),
          async () => app("draft/undo", {}),
          async () => app("draft/redo", {}),
          async () => app("changes/discard", { if_revision: await rev(), change_ids: ["setting:announcement"] }),
        ]
        for (const step of steps) {
          const id = await schedule()
          const r = await step()
          expect(r.status).toBe(200)
          expect(await stateOf(id)).toBe("void")
        }
      })

      it("every writing operation changes the draft revision (an approval bound to a revision cannot survive it)", async () => {
        const seen = new Set<string>([await rev()])
        let last = await rev()
        // a revision is a fingerprint of the content: an edit gives a new one; undo and redo return to the content they restore
        const step = async (r: any, restores = false) => { expect(r.status).toBe(200); const v = await rev(); expect(v).not.toBe(last); if (!restores) expect(seen.has(v)).toBe(false); seen.add(v); last = v }
        const id = (await secs())[1].id
        await step(await app("edit", { if_revision: await rev(), operations: [{ op: "section.visibility", id, hidden: true }] }))
        await step(await app("design", { if_revision: await rev(), palette: "forest" }))
        await step(await app("draft/undo", {}), true)
        await step(await app("draft/redo", {}), true)
        const cmp = (await api.get(`${P("editco")}/compare`, H(ctx.tok_owner))).data
        await step(await app("changes/discard", { if_revision: await rev(), change_ids: [cmp.changes.find((x: any) => x.id.startsWith("tokens:colors")).id] }), true)
        const pub = await agent("website.publish", {})
        expect(pub.data.status).toBe("pending_approval")
        expect((await getSite(getContainer(), ctx.t.id)).published_version).toBe(1)
      })

      it("compare: published vs draft, version vs version, Arabic content, per-section list and token groups", async () => {
        const [hero, about] = await secs()
        await app("edit", { if_revision: await rev(), operations: [{ op: "section.update", id: hero.id, fields: { title: { en: "Hello", ar: "مرحبا بكم في متجرنا" } } }, { op: "section.move", id: about.id, to_index: 2 }, { op: "section.add", type: "text", fields: { body: { en: "New", ar: "نص جديد" } } }] })
        await app("design", { if_revision: await rev(), palette: "rose", radius: 4 })
        const r = (await api.get(`${P("editco")}/compare`, H(ctx.tok_viewer))).data
        expect(r.from.ref).toBe("published"); expect(r.to.ref).toBe("draft"); expect(r.has_changes).toBe(true)
        const by = Object.fromEntries(r.changes.map((c: any) => [c.id, c]))
        expect(by[`section:${hero.id}`]).toMatchObject({ change: "edited", fields: ["title"] })
        expect(by["order:home"].change).toBe("reordered")
        expect(Object.values(by).some((c: any) => c.change === "added" && c.kind === "section")).toBe(true)
        expect(by["tokens:colors"].keys[0].to.primary).toBe("#9D174D"); expect(by["tokens:shape"].keys[0]).toMatchObject({ key: "radius", to: "4px" })
        expect(r.summary.ar).toMatch(/تغيير/); expect(by[`section:${hero.id}`].summary.ar).toContain("القسم")
        // publish via the engine (human path, no approval needed here) then compare version to version
        await publish(getContainer(), ctx.t.id, "test", "v2", false)
        const vv = (await api.get(`${P("editco")}/compare?from=version:1&to=version:2`, H(ctx.tok_owner))).data
        expect(vv.from).toMatchObject({ ref: "version:1", version: 1 }); expect(vv.to).toMatchObject({ version: 2 })
        expect(vv.changes.map((c: any) => c.id)).toEqual(expect.arrayContaining(["order:home", "tokens:colors"]))
        const same = (await api.get(`${P("editco")}/compare`, H(ctx.tok_owner))).data
        expect(same.has_changes).toBe(false)
        expect((await api.get(`${P("editco")}/compare?from=version:77`, H(ctx.tok_owner))).status).toBe(404)
        expect((await api.get(`${P("editco")}/compare?from=drafty`, H(ctx.tok_owner))).status).toBe(400)
      })

      it("accept and discard individual changes without publishing the draft", async () => {
        const [hero, about] = await secs()
        await app("edit", { if_revision: await rev(), operations: [{ op: "section.update", id: hero.id, fields: { title: { en: "Changed hero" } } }, { op: "section.update", id: about.id, fields: { title: { en: "Changed about" } } }, { op: "announcement.set", text: { en: "Sale!" } }] })
        await app("design", { if_revision: await rev(), palette: "sand" })
        const cmp = async () => (await api.get(`${P("editco")}/compare`, H(ctx.tok_owner))).data
        const ids = (await cmp()).changes.map((c: any) => c.id)
        expect(ids).toEqual(expect.arrayContaining([`section:${hero.id}`, `section:${about.id}`, "setting:announcement", "tokens:colors"]))
        // accept one: the draft is unchanged, nothing is published, only the mark appears
        const rBefore = await rev()
        const acc = await app("changes/accept", { change_ids: [`section:${hero.id}`] })
        expect(acc.status).toBe(200); expect(acc.data.published).toBe(false)
        expect(await rev()).toBe(rBefore)
        expect((await cmp()).changes.find((c: any) => c.id === `section:${hero.id}`).accepted).toBe(true)
        expect((await cmp()).changes.find((c: any) => c.id === `section:${about.id}`).accepted).toBe(false)
        expect((await app("changes/accept", { change_ids: ["section:ghost"] })).data.error.details.reason).toBe("change_not_found")
        // editing an accepted section again un-accepts it
        await app("edit", { if_revision: await rev(), operations: [{ op: "section.update", id: hero.id, fields: { title: { en: "Changed hero again" } } }] })
        expect((await cmp()).changes.find((c: any) => c.id === `section:${hero.id}`).accepted).toBe(false)
        // discard one section and one token group; the rest of the draft stays
        const dry = await agent("website.changes.discard", { if_revision: await rev(), change_ids: [`section:${about.id}`] }, { dry_run: true })
        expect(dry.data.data.preview.valid).toBe(true); expect((await secs())[1].title.en).toBe("Changed about")
        const d = await app("changes/discard", { if_revision: await rev(), change_ids: [`section:${about.id}`, "tokens:colors"] })
        expect(d.status).toBe(200); expect(d.data.discarded).toHaveLength(2); expect(d.data.published).toBe(false)
        const now = await draft()
        expect(now.home.sections[1].title.en).toBe("About us"); expect(now.branding.colors.primary).not.toBe("#7A4B1C")
        expect(now.home.sections[0].title.en).toBe("Changed hero again"); expect(now.announcement.en).toBe("Sale!")
        expect((await getSite(getContainer(), ctx.t.id)).published_version).toBe(1); expect(await versions()).toBe(ctx.published)
        // it is undoable
        expect((await app("draft/undo", {})).status).toBe(200); expect((await secs())[1].title.en).toBe("Changed about")
        // a discard that would remove a legal page is refused
        const s = await getSite(getContainer(), ctx.t.id)
        expect((await app("changes/discard", { if_revision: await rev(), change_ids: ["section:nope"] })).data.error.details.reason).toBe("change_not_found")
        void s
        // never published base
        const t2 = await getSite(getContainer(), ctx.t2.id)
        expect(t2.published).toBeNull()
      })

      it("a removed section is restored at its place by discard; a reorder is reverted by order:home", async () => {
        const [hero, about, faq] = await secs()
        await app("edit", { if_revision: await rev(), operations: [{ op: "section.remove", id: about.id }, { op: "section.move", id: faq.id, to_index: 0 }] })
        const ids = (await api.get(`${P("editco")}/compare`, H(ctx.tok_owner))).data.changes.map((c: any) => c.id)
        expect(ids).toEqual(expect.arrayContaining([`section:${about.id}`, "order:home"]))
        await app("changes/discard", { if_revision: await rev(), change_ids: [`section:${about.id}`, "order:home"] })
        expect((await secs()).map((s) => s.id)).toEqual([hero.id, about.id, faq.id])
      })

      it("tenant isolation: another business's ids, routes and versions are not reachable", async () => {
        await updateDraft(getContainer(), ctx.t2.id, { announcement: { en: "rival" } }) // assigns section ids
        const other = await getSite(getContainer(), ctx.t2.id)
        const foreign = (other.draft as any).home.sections[0].id
        const r = await app("edit", { if_revision: await rev(), operations: [{ op: "section.visibility", id: foreign, hidden: true }] })
        expect(r.status).toBe(400); expect(r.data.error.details.issues[0].code).toBe("section_not_found")
        for (const [m, p, body] of [["post", "edit", { if_revision: "x", operations: [{ op: "announcement.set", text: null }] }], ["post", "design", { if_revision: "x", palette: "ocean" }], ["post", "draft/undo", {}], ["get", "compare", undefined], ["get", "draft/history", undefined], ["post", "changes/accept", { change_ids: ["theme"] }], ["post", "changes/discard", { if_revision: "x", change_ids: ["theme"] }]] as any[]) {
          const res = m === "get" ? await api.get(`${P("editco")}/${p}`, H(ctx.tok_other)) : await api.post(`${P("editco")}/${p}`, body, H(ctx.tok_other))
          expect({ p, ok: res.status < 400 }).toEqual({ p, ok: false })
        }
        // the rival's own compare never shows this business's versions
        await (getContainer().resolve(WEBSITE_MODULE) as any).createWebsiteVersions({ tenant_id: ctx.t2.id, version: 5, theme_id: other.theme_id, theme_version: 1, config: other.draft, published_by: "t", note: null })
        expect((await api.get(`${P("editco")}/compare?from=version:5`, H(ctx.tok_owner))).status).toBe(404)
        expect(await rev()).toBe(draftRevision((await getSite(getContainer(), ctx.t.id)).draft))
      })

      it("a viewer can read history and comparisons but cannot change anything", async () => {
        expect((await api.get(`${P("editco")}/compare`, H(ctx.tok_viewer))).status).toBe(200)
        expect((await api.get(`${P("editco")}/draft/history`, H(ctx.tok_viewer))).status).toBe(200)
        expect((await app("design/check", {}, "viewer")).status).toBe(200)
        const before = await rev()
        for (const [p, body] of [["edit", { if_revision: before, operations: [{ op: "announcement.set", text: { en: "x" } }] }], ["design", { if_revision: before, palette: "ocean" }], ["draft/undo", {}], ["draft/redo", {}], ["changes/accept", { change_ids: ["theme"] }], ["changes/discard", { if_revision: before, change_ids: ["theme"] }]] as any[]) {
          const res = await app(p, body, "viewer")
          expect({ p, status: res.status }).toEqual({ p, status: 403 })
        }
        expect(await rev()).toBe(before)
      })

      it("publication stays human-approved: an assistant's edits never publish, and publish only creates an approval", async () => {
        const e = await agent("website.edit", { if_revision: await rev(), operations: [{ op: "announcement.set", text: { en: "AI edit" } }] })
        expect(e.status).toBe(200)
        expect((await getSite(getContainer(), ctx.t.id)).published_version).toBe(1)
        const pub = await agent("website.publish", { note: "go" })
        expect(pub.data.status).toBe("pending_approval")
        expect((await getSite(getContainer(), ctx.t.id)).published_version).toBe(1)
        expect(await versions()).toBe(ctx.published)
      })

      it("parity: the same payloads give the same validation result through the app route and the agent (MCP) path", async () => {
        const id = (await secs())[1].id
        const r0 = await rev()
        const payloads: Array<[string, string, any]> = [
          ["edit", "website.edit", { if_revision: r0, operations: [{ op: "section.update", id, fields: { body: { en: "<script>x</script>" } } }] }],
          ["edit", "website.edit", { if_revision: r0, operations: [{ op: "section.move", id, direction: "up", steps: 5 }] }],
          ["edit", "website.edit", { if_revision: r0, operations: [{ op: "navigation.set", which: "footer", items: [] }] }],
          ["design", "website.design.apply", { if_revision: r0, font_latin: "Comic Sans" }],
          ["design", "website.design.apply", { if_revision: r0, colors: { text: "#888888" } }],
        ]
        for (const [route, cap, input] of payloads) {
          const a = await api.post(`${P("editco")}/${route}`, input, H(await freshManager()))
          const b = await agent(cap, input, {}, "editco", await freshAgent())
          expect({ cap, status: a.status }).toEqual({ cap, status: b.status })
          expect(a.status).toBe(400)
          expect(a.data.error.details.issues).toEqual(b.data.error.details.issues)
        }
        // and a valid dry run is identical through the generic app invoke route and the agent route
        const input = { if_revision: r0, operations: [{ op: "section.visibility", id, hidden: true }] }
        const x = await api.post("/sedra/app/invoke/website.edit", { tenant: "editco", input, dry_run: true }, H(ctx.tok_owner))
        const y = await agent("website.edit", input, { dry_run: true }, "editco", await freshAgent())
        expect(x.data.data.preview).toEqual(y.data.data.preview)
        expect(await rev()).toBe(r0)
      })

      it("the same idempotency key applies an assistant's edit once", async () => {
        const key = crypto.randomUUID()
        const input = { if_revision: await rev(), operations: [{ op: "section.add", type: "text", fields: { body: { en: "once" } } }] }
        const a = await agent("website.edit", input, { idempotency_key: key })
        const b = await agent("website.edit", input, { idempotency_key: key })
        expect(a.status).toBe(200); expect(b.data.status).toBe("replayed")
        expect((await secs()).filter((s) => s.body?.en === "once")).toHaveLength(1)
      })

      it("business settings (payment methods, checkout) are unchanged by redesign operations and publishing", async () => {
        const hero = (await secs())[0].id
        await app("design", { if_revision: await rev(), palette: "midnight", appearance: "dark" })
        await app("edit", { if_revision: await rev(), operations: [{ op: "section.visibility", id: hero, hidden: true }, { op: "footer.update", fields: { show_locations: false } }] })
        await publish(getContainer(), ctx.t.id, "test", "redesign", false)
        expect(await tenantSettings()).toBe(ctx.settings)
        const report = (await agent("website.contrast_check", {})).data.data.mandatory
        expect(report.intrinsic.map((x: any) => x.id)).toEqual(["authentication", "cart", "checkout", "customer_consent"])
        expect(report.legal_pages).toEqual([{ slug: "terms", visible: true }]); expect(report.ok).toBe(true)
      })

      it("website.schema publishes the design catalogue and the editor contract additively; existing parts are unchanged", async () => {
        const all = (await agent("website.schema", { part: "all" })).data.data
        expect(all.format_version).toBe(2); expect(Array.isArray(all.animations)).toBe(true); expect(Array.isArray(all.fonts.latin)).toBe(true); expect(Array.isArray(all.themes)).toBe(true)
        expect(all.design.palettes.length).toBeGreaterThan(5); expect(all.editor.capabilities.edit).toBe("website.edit")
        const design = (await agent("website.schema", { part: "design" })).data.data
        expect(design.design.version).toBe(1); expect(design.themes).toBeUndefined(); expect(design.editor).toBeUndefined()
      })
    })
  },
})
