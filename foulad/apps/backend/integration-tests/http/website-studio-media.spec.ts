import crypto from "crypto"
import sharp from "sharp"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { generateSecret } from "../../src/lib/foulad/keys"
import { getSite, updateDraft, draftRevision } from "../../src/lib/foulad/website"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(300 * 1000)

// Crops read the stored original back and store a copy: both go to fakes while a test asks for them (production reads
// media.sedra.one and writes through the ingest Worker). Everything else uses the real implementation.
const mockRead = jest.fn()
// media.import_url downloads through ssrf-guard; a test may supply the downloaded file, everything else is the real guard.
jest.mock("../../src/lib/foulad/ssrf-guard", () => {
  const actual = jest.requireActual("../../src/lib/foulad/ssrf-guard")
  return { ...actual, fetchPublicHttps: (...a: any[]) => ((global as any).__importFake ? (global as any).__importFake(...a) : actual.fetchPublicHttps(...a)) }
})
jest.mock("../../src/lib/foulad/media-store", () => ({
  readStoredImage: (...a: any[]) => mockRead(...a),
  storeImage: (...a: any[]) => (global as any).__storeFake(...a),
}))

/**
 * Website Studio artwork (docs/media-artwork.md) on real Postgres, through the doors a client can use: the single-use
 * upload link, the app routes, the human invoke route and the agent (MCP) invoke route. Two businesses; a manager, an
 * operator, a viewer and an AI assistant in the first. Each test is a regression for one vulnerability class:
 * hostile files, candidates that nobody selected, assignment without alt text or by the wrong role, external or foreign
 * media in website content, and cross-tenant reads, replaces and deletes.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Website Studio media and artwork", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const P = (t: string) => `/sedra/app/businesses/${t}`
      const user = async (email: string) => (await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })).result[0].id as string
      const web = () => getContainer().resolve(WEBSITE_MODULE) as any
      const png = (w = 120, h = 60, bg = "#c33") => sharp({ create: { width: w, height: h, channels: 3, background: bg } }).png().toBuffer()
      const uniquePng = (n: number) => sharp({ create: { width: 160, height: 90, channels: 3, background: { r: n % 255, g: (n * 7) % 255, b: (n * 13) % 255 } } }).png().toBuffer()
      /** Human or AI call of one capability. */
      const human = (tok: string, tenant: string, cap: string, input: any, extra: any = {}) => api.post(`/sedra/app/invoke/${cap}`, { tenant, input, idempotency_key: crypto.randomUUID(), ...extra }, H(tok))
      const ai = (cap: string, input: any, extra: any = {}, tenant = "wsmedia") => api.post(`/sedra/agent/invoke/${cap}`, { tenant, input, idempotency_key: crypto.randomUUID(), ...extra }, ctx.AI)
      const code = (r: any) => r.data?.error?.details?.reason ?? r.data?.error?.code
      const issues = (r: any) => (r.data?.error?.details?.issues ?? []).map((i: any) => i.code)
      const draftOf = async (tenantId: string) => (await getSite(getContainer(), tenantId)).draft
      const rev = async (tenantId: string) => draftRevision(await draftOf(tenantId))
      const heroId = async () => (await draftOf(ctx.t.id)).home.sections.find((s: any) => s.type === "hero")?.id
      const audits = async (capability: string) => (await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability, tenant_id: ctx.t.id }, { take: 20 }))
      const keepApprovalLive = async (id: string) => { await (getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any).raw("update foulad_approval_request set expires_at = now() + interval '1 hour' where id = ?", [id]) }
      const pathOf = (url: string) => new URL(url).pathname
      /** PUT raw bytes to an upload link, as an assistant's HTTP client would. */
      const put = (url: string, body: Buffer | string, type: string, close = false) => api.put(pathOf(url), body, { headers: { "content-type": type, ...(close ? { connection: "close" } : {}) }, validateStatus: () => true, transformRequest: [(d: any) => d] } as any)
      async function uploadLink(input: any = {}) {
        const r = await ai("media.upload_url.create", input)
        expect(r.data.ok).toBe(true)
        return r.data.data
      }
      async function stageCandidate(n: number, input: any = {}) {
        const link = await uploadLink(input)
        const up = await put(link.upload_url, await uniquePng(n), "image/png")
        expect(up.status).toBe(200)
        return up.data.asset
      }
      async function ownAsset(tenantId: string, handle: string, n: number, extra: any = {}) {
        const sha = crypto.createHash("sha256").update(`${handle}-${n}`).digest("hex")
        return web().createMediaAssets({ tenant_id: tenantId, sha256: sha, url: `https://media.sedra.one/media/${handle}/uploads/${sha.slice(0, 40)}-o.jpg`, content_type: "image/jpeg", bytes: 10, total_bytes: 10, variants: [], source: "upload", ...extra })
      }

      /** A candidate row with a public https URL (the test file provider serves http, which website content refuses). */
      const candidateRow = (n: number, extra: any = {}) => ownAsset(ctx.t.id, "wsmedia", 100 + n, { source: "ai", tags: ["sedra:assistant"], uploaded_by: "api_client:ai_test", ...extra })
      const view = (a: any) => ({ id: a.id, url: a.url })

      /** Crops read the stored original back and store a copy: both go to fakes here (production reads media.sedra.one and writes through the ingest Worker). */
      const fakeStorage = () => {
        const stored = new Map<string, Buffer>()
        mockRead.mockImplementation(async () => png(400, 200))
        ;(global as any).__storeFake = async (_c: any, key: string, body: Buffer) => { stored.set(key, body); return `https://media.sedra.one/${key}` }
        return stored
      }
      afterEach(() => { mockRead.mockReset();  })

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        ctx.t = (await provisionTenant(c, { handle: "wsmedia", name: "WS Media", settings: { test_business: true } })).tenant
        ctx.t2 = (await provisionTenant(c, { handle: "wsother", name: "WS Other", settings: { test_business: true } })).tenant
        ctx.owner = await user("owner@wsmedia.test")
        ctx.operator = await user("operator@wsmedia.test")
        ctx.viewer = await user("viewer@wsmedia.test")
        ctx.owner2 = await user("owner@wsother.test")
        await tenants.createTenantMembers([
          { tenant_id: ctx.t.id, actor_type: "user", actor_id: ctx.owner, role: "owner" },
          { tenant_id: ctx.t.id, actor_type: "user", actor_id: ctx.operator, role: "operator" },
          { tenant_id: ctx.t.id, actor_type: "user", actor_id: ctx.viewer, role: "viewer" },
          { tenant_id: ctx.t2.id, actor_type: "user", actor_id: ctx.owner2, role: "owner" },
        ])
        ctx.tok = (await issueSession(c, ctx.owner, "email")).access_token
        ctx.opTok = (await issueSession(c, ctx.operator, "email")).access_token
        ctx.viewTok = (await issueSession(c, ctx.viewer, "email")).access_token
        ctx.tok2 = (await issueSession(c, ctx.owner2, "email")).access_token
        const s = generateSecret("fos_ai")
        const client = await tenants.createApiClients({ name: "AI", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ["storefront:read", "storefront:write"] } })
        await tenants.createTenantMembers({ tenant_id: ctx.t.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        ctx.AI = { headers: { authorization: `Bearer ${s.token}` }, validateStatus: () => true }
        expect((await api.get(`${P("wsmedia")}/website`, H(ctx.tok))).status).toBe(200)
        expect((await api.get(`${P("wsother")}/website`, H(ctx.tok2))).status).toBe(200)
        // A hero section to place artwork on (the starter draft may have none).
        const seeded = await human(ctx.tok, "wsmedia", "website.update_draft", { patch: { home: { sections: [{ type: "hero", title: { en: "Welcome", ar: "أهلا" } }] } } })
        expect({ status: seeded.data.status, error: seeded.data.error }).toEqual({ status: "success", error: undefined })
        ctx.own = await ownAsset(ctx.t.id, "wsmedia", 1, { alt: { en: "Own", ar: "خاص" } })
        ctx.foreign = await ownAsset(ctx.t2.id, "wsother", 2, { alt: { en: "Theirs", ar: "لهم" } })
      })

      /* ------------------------------------------------------------- the authorised upload flow */

      it("an assistant uploads through the single-use link; the image is a candidate, never bytes in tool arguments", async () => {
        const link = await uploadLink({ purpose: "hero", crop: { x: 0.1, y: 0, w: 0.8, h: 1 } })
        expect(link).toMatchObject({ method: "PUT", single_use: true, max_bytes: 15 * 1024 * 1024, result_state: "candidate" })
        // The link carries no secret: only the business, the issuing client, the expiry, a nonce and the staging hints, signed.
        const [payload] = link.upload_url.split("/").pop().split(".")
        expect(Object.keys(JSON.parse(Buffer.from(payload, "base64url").toString())).sort()).toEqual(["a", "e", "n", "s", "t"])
        expect(Date.parse(link.expires_at) - Date.now()).toBeLessThanOrEqual(15 * 60_000 + 1000)
        // The tool's input has no field for file content.
        expect((await ai("media.upload_url.create", { data_base64: "AAAA" })).data.ok).toBe(false)

        const bytes = await png(1800, 900)
        const up = await put(link.upload_url, bytes, "image/png")
        expect(up.status).toBe(200)
        expect(up.data.asset).toMatchObject({ source: "ai", staging: { state: "candidate", source: "assistant_upload", purpose: "hero", crop_hint: { x: 0.1, y: 0, w: 0.8, h: 1 } } })
        expect(up.data.asset.staging.created_by).toMatch(/^api_client:/)
        expect(up.data.asset.srcset).toContain("480w")
        expect(up.data.asset.url).toMatch(/-o\.jpg$/)
        expect(up.data.asset.tags).toEqual([])
        // Single use.
        const again = await put(link.upload_url, bytes, "image/png")
        expect([again.status, code(again)]).toEqual([409, "already_used"])
      })

      it("upload links are bound to the business and the signature: tampering and other businesses fail", async () => {
        const link = await uploadLink()
        const [payload, sig] = link.upload_url.split("/").pop().split(".")
        const doc = JSON.parse(Buffer.from(payload, "base64url").toString())
        const forged = `${Buffer.from(JSON.stringify({ ...doc, t: ctx.t2.id })).toString("base64url")}.${sig}`
        const r = await put(`https://x/sedra/media/upload/${forged}`, await png(), "image/png")
        expect(r.status).toBe(401)
        expect((await web().listMediaAssets({ tenant_id: ctx.t2.id, tags: ["sedra:assistant"] }, { take: 5 })).length).toBe(0)
        // A viewer cannot ask for one; an assistant cannot ask for another business's link.
        expect((await human(ctx.viewTok, "wsmedia", "media.upload_url.create", {})).status).toBe(403)
        expect((await ai("media.upload_url.create", {}, {}, "wsother")).data.ok).toBe(false)
      })

      it("hostile files are refused through the upload link and nothing is stored", async () => {
        const before = (await web().listMediaAssets({ tenant_id: ctx.t.id }, { take: 100 })).length
        const png1 = await png()
        const hostile: Array<[string, Buffer | string, string, string]> = [
          ["svg with script", `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`, "image/svg+xml", "svg_not_allowed"],
          ["svg posing as png", `<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>`, "image/png", "svg_not_allowed"],
          ["svg foreignObject", `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>`, "image/png", "svg_not_allowed"],
          ["billion laughs", `<?xml version="1.0"?><!DOCTYPE l [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;&a;">]><svg xmlns="http://www.w3.org/2000/svg"><text>&b;</text></svg>`, "image/png", "svg_not_allowed"],
          ["gif with script", Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0, 0, 0]), Buffer.from("<script>alert(1)</script>")]), "image/gif", "unsupported_type"],
          ["gif declared png", Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0, 0, 0])]), "image/png", "unsupported_type"],
          ["png with html appended", Buffer.concat([png1, Buffer.from("<html><script>alert(1)</script></html>")]), "image/png", "active_content_detected"],
          ["png declared jpeg", png1, "image/jpeg", "type_mismatch"],
          ["png declared html", png1, "text/html", "type_mismatch"],
          ["truncated png", png1.subarray(0, png1.length - 30), "image/png", "corrupt_image"],
          ["html page", "<html><body>x</body></html>", "image/png", "unsupported_type"],
          ["zero bytes", Buffer.alloc(0), "image/png", "empty_file"],
        ]
        for (const [name, body, type, want] of hostile) {
          const link = await uploadLink()
          const r = await put(link.upload_url, body, type)
          expect([name, r.status, code(r)]).toEqual([name, 400, want])
        }
        expect((await web().listMediaAssets({ tenant_id: ctx.t.id }, { take: 100 })).length).toBe(before)
      })

      it("an upload larger than 15 MB is refused while streaming", async () => {
        const link = await uploadLink()
        const r = await put(link.upload_url, Buffer.concat([(await png()).subarray(0, 40), Buffer.alloc(16 * 1024 * 1024)]), "image/png", true)
        expect([r.status, code(r)]).toEqual([400, "too_large"])
      })

      /* ------------------------------------------------------------- candidates vs selection */

      it("a candidate cannot reach the website draft by any write path; selecting it does", async () => {
        const cand = view(await candidateRow(11))
        const before = await rev(ctx.t.id)
        const patch = { home: { sections: [{ type: "image_banner", image_url: cand.url, alt: { en: "x", ar: "س" } }] } }
        const a = await ai("website.update_draft", { patch })
        const b = await api.post(`${P("wsmedia")}/website/draft`, patch, H(ctx.tok))
        const c = await api.post(`${P("wsmedia")}/website/draft`, { ...patch, assisted_by: "manual" }, H(ctx.tok))
        const d = await human(ctx.tok, "wsmedia", "website.update_draft", { patch })
        for (const r of [a, b, c, d]) { expect(r.status).toBe(400); expect(issues(r)).toContain("media_not_selected") }
        expect(await rev(ctx.t.id)).toBe(before)
        // Staged candidates are listed for the merchant.
        const list = await human(ctx.tok, "wsmedia", "media.search", { candidates_only: true })
        expect(list.data.data.assets.map((x: any) => x.id)).toContain(cand.id)
      })

      it("an assistant's assignment is only a request; the merchant's approval is the recorded selection (alt in both languages, crop applied as a parameter)", async () => {
        const files = fakeStorage()
        const cand = view(await candidateRow(12, { tags: ["sedra:assistant", "sedra:purpose=hero"] }))
        const hid = await heroId()
        const before = await rev(ctx.t.id)
        const input = { asset_id: cand.id, path: `/home/sections/@${hid}/image_url`, alt: { en: "Spring collection", ar: "تشكيلة الربيع" }, crop: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, purpose: "hero" }
        const req = await ai("media.assign_to_draft", input)
        expect(req.data.status).toBe("pending_approval")
        expect(await rev(ctx.t.id)).toBe(before)
        expect((await web().listMediaAssets({ id: cand.id }, { take: 1 }))[0].tags).not.toContain("sedra:selected")
        await keepApprovalLive(req.data.approval_id)
        // The assistant cannot decide its own request; a viewer cannot either.
        expect((await api.post(`/sedra/app/approvals/${req.data.approval_id}/decide`, { decision: "approve" }, H(ctx.viewTok))).status).toBe(403)
        const dec = await api.post(`/sedra/app/approvals/${req.data.approval_id}/decide`, { decision: "approve" }, H(ctx.tok))
        expect(dec.status).toBe(200)
        const hero = (await draftOf(ctx.t.id)).home.sections.find((s: any) => s.id === hid)
        // The crop is a copy with its own library row and files (480/960/1600 sizes); the original is untouched.
        expect(hero.image_url).not.toBe(cand.url)
        expect(hero.image_url).toMatch(/^https:\/\/media\.sedra\.one\/media\/wsmedia\/uploads\/[a-f0-9]{40}-o\.(jpg|png)$/)
        const copy = (await web().listMediaAssets({ url: hero.image_url, tenant_id: ctx.t.id }, { take: 1 }))[0]
        expect(copy).toMatchObject({ source: "ai", width: 320, height: 160 })
        expect(copy.tags).toEqual(expect.arrayContaining([`sedra:derived=${cand.id}`, "sedra:crop=0.1,0.1,0.8,0.8", "sedra:selected"]))
        expect([...files.keys()].filter((k) => k.endsWith(".webp")).length).toBe(3)
        for (const w of [480, 960, 1600]) expect(copy.variants.map((v: any) => v.width)).toContain(w)
        expect((await web().listMediaAssets({ id: cand.id }, { take: 1 }))[0]).toMatchObject({ url: cand.url, sha256: expect.any(String) })
        expect(hero.image_alt).toEqual({ en: "Spring collection", ar: "تشكيلة الربيع" })
        const stored = (await web().listMediaAssets({ id: cand.id }, { take: 1 }))[0]
        expect(stored.tags).toContain("sedra:selected")
        expect(stored.alt).toMatchObject({ en: "Spring collection", ar: "تشكيلة الربيع" })
        const sel = await audits("media.assign_to_draft.selection")
        expect(sel.length).toBe(1)
        expect(sel[0].result_summary).toMatchObject({ approval_id: req.data.approval_id, alt_en: "Spring collection" })
        // The website is still unpublished: assignment never publishes.
        expect((await getSite(getContainer(), ctx.t.id)).published_version).toBeFalsy()
        // The selected image may now be used by ordinary draft edits, with or without the crop parameter.
        const ok = await ai("website.update_draft", { patch: { announcement: { en: "Hello" } }, if_revision: await rev(ctx.t.id) })
        expect(ok.data.ok).toBe(true)
      })

      it("the merchant can assign directly; alt text is required in both languages, plain text and bounded", async () => {
        const cand = view(await candidateRow(13))
        const hid = await heroId()
        const path = `/home/sections/@${hid}/image_url`
        const before = await rev(ctx.t.id)
        const bad: Array<[string, any, string]> = [
          ["no alt", undefined, "invalid_input"],
          ["English only", { en: "Only English", ar: "" }, "alt_required"],
          ["Arabic only", { en: "", ar: "عربي" }, "alt_required"],
          ["html", { en: "<img src=x onerror=alert(1)>", ar: "ok" }, "alt_not_plain_text"],
          ["template token", { en: "{{trading_name}}", ar: "ok" }, "alt_not_plain_text"],
          ["too long", { en: "x".repeat(201), ar: "ok" }, "invalid_input"],
        ]
        for (const [name, alt, want] of bad) {
          const r = await human(ctx.tok, "wsmedia", "media.assign_to_draft", { asset_id: cand.id, path, ...(alt ? { alt } : {}) })
          expect([name, r.status, code(r)]).toEqual([name, 400, want])
        }
        expect(await rev(ctx.t.id)).toBe(before)
        expect((await web().listMediaAssets({ id: cand.id }, { take: 1 }))[0].tags).not.toContain("sedra:selected")
        const ok = await human(ctx.tok, "wsmedia", "media.assign_to_draft", { asset_id: cand.id, path, alt: { en: "A scarf", ar: "وشاح" } })
        expect({ status: ok.data.status, error: ok.data.error }).toEqual({ status: "success", error: undefined })
        expect(ok.data.data).toMatchObject({ assigned: true, published: false })
        expect((await draftOf(ctx.t.id)).home.sections.find((s: any) => s.id === hid).image_url).toBe(cand.url)
      })

      it("assignment by a viewer or operator is refused, foreign asset ids are not found, bad places are refused", async () => {
        const own = ctx.own
        const hid = await heroId()
        const input = { asset_id: own.id, path: `/home/sections/@${hid}/image_url`, alt: { en: "A", ar: "ا" } }
        const before = await rev(ctx.t.id)
        expect((await human(ctx.viewTok, "wsmedia", "media.assign_to_draft", input)).status).toBe(403)
        expect((await human(ctx.opTok, "wsmedia", "media.assign_to_draft", input)).status).toBe(403)
        // Another business's asset: same answer as a missing one.
        const f = await human(ctx.tok, "wsmedia", "media.assign_to_draft", { ...input, asset_id: ctx.foreign.id })
        const m = await human(ctx.tok, "wsmedia", "media.assign_to_draft", { ...input, asset_id: "med_missing" })
        expect([f.status, m.status]).toEqual([404, 404])
        expect(f.data.error.message).toBe(m.data.error.message)
        // Another business cannot be addressed by the first one's manager or assistant.
        expect((await human(ctx.tok, "wsother", "media.assign_to_draft", { ...input, asset_id: ctx.foreign.id })).status).toBe(403)
        expect((await ai("media.assign_to_draft", { ...input, asset_id: ctx.foreign.id }, {}, "wsother")).data.ok).toBe(false)
        // Logo, favicon, links and prototype paths are not image places.
        for (const path of ["/branding/logo_url", "/branding/favicon_url", "/home/sections/@nope/image_url", `/home/sections/@${hid}/cta/href`, "/__proto__/x", "/home/sections/@" + hid + "/title"]) {
          const r = await human(ctx.tok, "wsmedia", "media.assign_to_draft", { ...input, path })
          expect([path, r.status >= 400]).toEqual([path, true])
        }
        // A crop outside the image is refused.
        expect((await human(ctx.tok, "wsmedia", "media.assign_to_draft", { ...input, crop: { x: 0.6, y: 0, w: 0.6, h: 1 } })).status).toBe(400)
        expect(await rev(ctx.t.id)).toBe(before)
      })

      it("replace_in_draft is a selection too: alt text in both languages is required and an assistant only requests it", async () => {
        const cand = view(await candidateRow(14))
        const hid = await heroId()
        const set = await human(ctx.tok, "wsmedia", "website.update_draft", { patch: { home: { sections: [{ type: "hero", id: hid, title: { en: "Hi" }, image_url: ctx.own.url }] } } })
        expect(set.data.ok).toBe(true)
        const no = await human(ctx.tok, "wsmedia", "media.replace_in_draft", { from_url: ctx.own.url, to_asset_id: cand.id })
        expect([no.status, code(no)]).toEqual([400, "alt_required"])
        expect((await web().listMediaAssets({ id: cand.id }, { take: 1 }))[0].tags).not.toContain("sedra:selected")
        expect((await human(ctx.viewTok, "wsmedia", "media.replace_in_draft", { from_url: ctx.own.url, to_asset_id: cand.id, alt: { en: "A", ar: "ا" } })).status).toBe(403)
        expect((await human(ctx.tok, "wsmedia", "media.replace_in_draft", { from_url: ctx.own.url, to_asset_id: ctx.foreign.id, alt: { en: "A", ar: "ا" } })).status).toBe(404)
        const req = await ai("media.replace_in_draft", { from_url: ctx.own.url, to_asset_id: cand.id, alt: { en: "A", ar: "ا" } })
        expect(req.data.status).toBe("pending_approval")
        expect(JSON.stringify(await draftOf(ctx.t.id))).not.toContain(cand.url)
        const ok = await human(ctx.tok, "wsmedia", "media.replace_in_draft", { from_url: ctx.own.url, to_asset_id: cand.id, alt: { en: "A", ar: "ا" } })
        expect(ok.data.data).toMatchObject({ replaced: 1, to_url: cand.url })
        expect((await web().listMediaAssets({ id: cand.id }, { take: 1 }))[0].tags).toContain("sedra:selected")
        expect((await audits("media.replace_in_draft.selection")).length).toBe(1)
      })

      it("a client cannot forge a selection or inject markup through media.update", async () => {
        const cand = view(await candidateRow(15))
        for (const r of [await ai("media.update", { id: cand.id, tags: ["sedra:selected"] }), await human(ctx.tok, "wsmedia", "media.update", { id: cand.id, tags: ["SEDRA:selected"] })]) expect([r.status, code(r)]).toEqual([400, "reserved_tag"])
        const html = await human(ctx.tok, "wsmedia", "media.update", { id: cand.id, alt: { en: "<script>1</script>" } })
        expect([html.status, code(html)]).toEqual([400, "alt_not_plain_text"])
        const keep = await human(ctx.tok, "wsmedia", "media.update", { id: cand.id, tags: ["summer"] })
        expect(keep.data.data.tags).toEqual(["summer"])
        expect((await web().listMediaAssets({ id: cand.id }, { take: 1 }))[0].tags).toContain("sedra:assistant")
        const patch = { home: { sections: [{ type: "image_banner", image_url: cand.url }] } }
        expect(issues(await ai("website.update_draft", { patch }))).toContain("media_not_selected")
      })

      /* ------------------------------------------------------------- external and foreign media in website content */

      it("website content cannot reference an external URL or another business's file, on every write path", async () => {
        const before = await rev(ctx.t.id)
        const hid = await heroId()
        const hostile = [
          ["external image", "https://attacker.example/pixel.png"],
          ["external with library-looking path", "https://attacker.example/media/wsmedia/uploads/a.jpg"],
          ["another business's media", ctx.foreign.url],
          ["another business's size variant", ctx.foreign.url.replace(/-o\.jpg$/, "-w960.webp")],
          ["library file with a query smuggled in", `${ctx.own.url}?x=https://evil`],
        ] as const
        for (const [name, url] of hostile) {
          const patch = { home: { sections: [{ type: "hero", id: hid, title: { en: "Hi" }, image_url: url }] } }
          const doors: Array<[string, any]> = [
            ["app route (no assisted_by)", await api.post(`${P("wsmedia")}/website/draft`, patch, H(ctx.tok))],
            ["app route (manual)", await api.post(`${P("wsmedia")}/website/draft`, { ...patch, assisted_by: "manual" }, H(ctx.tok))],
            ["app route (template)", await api.post(`${P("wsmedia")}/website/draft`, { ...patch, assisted_by: "template" }, H(ctx.tok))],
            ["app route (cloud)", await api.post(`${P("wsmedia")}/website/draft`, { ...patch, assisted_by: "cloud" }, H(ctx.tok))],
            ["human invoke", await human(ctx.tok, "wsmedia", "website.update_draft", { patch })],
            ["agent invoke", await ai("website.update_draft", { patch })],
            ["agent invoke declaring manual", await ai("website.update_draft", { patch, assisted_by: "manual" })],
          ]
          for (const [door, r] of doors) expect([name, door, r.status]).toEqual([name, door, 400])
          // Templates and system writers use updateDraft directly: the same refusal at the write itself.
          await expect(updateDraft(getContainer(), ctx.t.id, patch as any, undefined, undefined, { type: "system", id: "template", channel: "onboarding" } as any)).rejects.toMatchObject({ details: { reason: "draft_validation_failed" } })
        }
        // gallery and seo and mobile image fields are covered too
        for (const patch of [
          { seo: { image_url: "https://attacker.example/og.png" } },
          { home: { sections: [{ type: "gallery", images: [{ url: "https://attacker.example/g.png" }] }] } },
          { home: { sections: [{ type: "hero", id: hid, title: { en: "Hi" }, image_mobile_url: ctx.foreign.url }] } },
        ]) {
          expect((await api.post(`${P("wsmedia")}/website/draft`, patch, H(ctx.tok))).status).toBe(400)
          expect((await ai("website.update_draft", { patch })).status).toBe(400)
        }
        // Foreign media ids are not resolved either (same answer as a missing id).
        const byId = await ai("website.update_draft", { patch: { home: { sections: [{ type: "hero", title: { en: "Hi" }, image_media_id: ctx.foreign.id }] } } })
        expect([byId.status, issues(byId)]).toEqual([400, ["unknown_media"]])
        expect((await api.post(`${P("wsmedia")}/website/draft`, { home: { sections: [{ type: "hero", title: { en: "Hi" }, image_media_id: ctx.foreign.id }] } }, H(ctx.tok))).status).toBe(400)
        expect(await rev(ctx.t.id)).toBe(before)
        // The business's own library file is accepted through the same doors.
        const good = { home: { sections: [{ type: "hero", id: hid, title: { en: "Hi" }, image_url: ctx.own.url }] } }
        expect((await api.post(`${P("wsmedia")}/website/draft`, good, H(ctx.tok))).status).toBe(200)
      })

      /* ------------------------------------------------------------- import_url SSRF through the same doors */

      it("media.import_url refuses internal, metadata and non-https targets for people and assistants alike", async () => {
        const targets: Array<[string, string]> = [
          ["https://169.254.169.254/latest/meta-data/", "url_not_allowed"], ["https://127.0.0.1/x.png", "url_not_allowed"], ["https://[::1]/x.png", "url_not_allowed"],
          ["https://[::ffff:7f00:1]/x.png", "url_not_allowed"], ["https://[::ffff:a9fe:a9fe]/x.png", "url_not_allowed"], ["https://[64:ff9b::a9fe:a9fe]/x.png", "url_not_allowed"],
          ["https://[2002:7f00:1::]/x.png", "url_not_allowed"], ["https://[fec0::1]/x.png", "url_not_allowed"], ["https://198.18.0.1/x.png", "url_not_allowed"],
          ["http://example.com/x.png", "https_only"], ["https://user:pw@example.com/x.png", "url_not_allowed"], ["https://example.com:8443/x.png", "url_not_allowed"],
        ]
        for (const [url, want] of targets) {
          const a = await ai("media.import_url", { url })
          const h = await human(ctx.tok, "wsmedia", "media.import_url", { url })
          expect([url, a.data.ok, a.data.error?.details?.reason]).toEqual([url, false, want])
          expect([url, h.status, code(h)]).toEqual([url, 400, want])
        }
        expect((await web().listMediaAssets({ tenant_id: ctx.t.id, source: ["import", "ai"] }, { take: 5 })).length).toBe(0)
      })

      it("an image an assistant imports from a link is a candidate too: no route around the selection step", async () => {
        const bytes = await png(300, 150, "#0a0")
        ;(global as any).__importFake = async (url: string) => ({ body: bytes, final_url: url, content_type: "image/png" })
        const imp = await ai("media.import_url", { url: "https://images.example/art.png", ai_generated: true })
        expect(imp.data.ok).toBe(true)
        const asset = imp.data.data.asset
        expect(asset).toMatchObject({ source: "ai", staging: { state: "candidate", source: "assistant_upload" } })
        // The test file provider serves http; website content needs https, so the row gets the https form of the same file.
        await web().updateMediaAssets({ id: asset.id, url: `https://media.sedra.one/media/wsmedia/uploads/${"c".repeat(40)}-o.jpg` })
        const before = await rev(ctx.t.id)
        const byId = await ai("website.update_draft", { patch: { home: { sections: [{ type: "hero", title: { en: "Hi" }, image_media_id: asset.id }] } } })
        expect([byId.status, issues(byId)]).toEqual([400, ["media_not_selected"]])
        const byUrl = await api.post(`${P("wsmedia")}/website/draft`, { home: { sections: [{ type: "hero", title: { en: "Hi" }, image_url: `https://media.sedra.one/media/wsmedia/uploads/${"c".repeat(40)}-o.jpg` }] } }, H(ctx.tok))
        expect([byUrl.status, issues(byUrl)]).toEqual([400, ["media_not_selected"]])
        expect(await rev(ctx.t.id)).toBe(before)
        // A person's own import is an ordinary library image.
        const other = await png(310, 150, "#00a")
        ;(global as any).__importFake = async (url: string) => ({ body: other, final_url: url, content_type: "image/png" })
        const mine = await human(ctx.tok, "wsmedia", "media.import_url", { url: "https://images.example/mine.png" })
        expect(mine.data.data.asset.staging.state).toBe("library")
      })

      it("external and foreign-tenant images are refused (storefront.content.update takes no image); licensed platform library images pass", async () => {
        const before = await rev(ctx.t.id)
        // The compatibility route has no image field at all (strict input): an image cannot enter through it.
        const ext = await ai("storefront.content.update", { hero_title: { en: "Hi" }, image_url: "https://evil.example/x.jpg" })
        expect(ext.status).toBe(400)
        // website.update_draft: an external and a foreign-tenant image are refused.
        const ext2 = await ai("website.update_draft", { patch: { home: { sections: [{ type: "hero", title: { en: "Hi" }, image_url: "https://evil.example/x.jpg" }] } } })
        expect(issues(ext2)).toEqual(["url_not_in_media_library"])
        const foreign = await ai("website.update_draft", { patch: { home: { sections: [{ type: "hero", title: { en: "Hi" }, image_url: `https://media.sedra.one/media/wsother/uploads/${"d".repeat(40)}-o.jpg` }] } } })
        expect(issues(foreign)).toEqual(["url_not_in_media_library"])
        expect(await rev(ctx.t.id)).toBe(before)
        const url = `https://media.sedra.one/media/_platform/library/${"e".repeat(40)}-o.jpg`
        await web().createPlatformMedias({ sha256: "e".repeat(64), url, content_type: "image/jpeg", width: 100, height: 100, bytes: 10, total_bytes: 10, licence_id: "CC0-1.0", licence_url: "https://x.example/l", author: "a", source_url: "https://x.example/s", verified_at: "2026-01-01", verified_by: "owner", status: "active" })
        // The write guard itself accepts a licensed platform-library URL (the shared draft validator, owned by another
        // change, decides separately whether a bare URL is allowed).
        const { websiteMediaIssues } = require("../../src/lib/foulad/media-assignment") as typeof import("../../src/lib/foulad/media-assignment.js")
        expect(await websiteMediaIssues(getContainer(), ctx.t.id, { home: { sections: [{ type: "hero", image_url: url }] } }, [])).toEqual([])
      })

      /* ------------------------------------------------------------- cross-tenant */

      it("another business can neither read, change, delete nor list this business's media", async () => {
        const cand = await stageCandidate(16)
        const reads = [await human(ctx.tok2, "wsother", "media.get", { id: cand.id }), await human(ctx.tok2, "wsother", "media.update", { id: cand.id, alt: { en: "mine" } }), await human(ctx.tok2, "wsother", "media.delete", { id: cand.id })]
        for (const r of reads) expect(r.status).toBe(404)
        expect((await human(ctx.tok2, "wsmedia", "media.get", { id: cand.id })).status).toBe(403)
        expect((await human(ctx.tok2, "wsother", "media.search", {})).data.data.assets.map((a: any) => a.id)).not.toContain(cand.id)
        expect((await api.get(`${P("wsother")}/media`, H(ctx.tok2))).data.items.map((a: any) => a.id)).not.toContain(cand.id)
        expect((await api.get(`${P("wsmedia")}/media`, H(ctx.tok2))).status).toBe(403)
        expect((await web().listMediaAssets({ id: cand.id }, { take: 1 })).length).toBe(1)
      })
    })
  },
})
