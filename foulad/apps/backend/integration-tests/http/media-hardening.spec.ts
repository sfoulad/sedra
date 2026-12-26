import crypto from "crypto"
import sharp from "sharp"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { generateSecret } from "../../src/lib/foulad/keys"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"

jest.setTimeout(300 * 1000)

/**
 * Media hardening on real Postgres, through every door a client can use: the single-use upload link, the human invoke
 * route and the agent (MCP) invoke route. One regression per vulnerability class: hostile files and polyglots, MIME
 * mismatch, oversize, and SSRF on media.import_url (people and assistants get the same refusals).
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Media hardening", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const user = async (email: string) => (await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })).result[0].id as string
      const web = () => getContainer().resolve(WEBSITE_MODULE) as any
      const png = (w = 120, h = 60, bg = "#c33") => sharp({ create: { width: w, height: h, channels: 3, background: bg } }).png().toBuffer()
      const human = (tok: string, tenant: string, cap: string, input: any) => api.post(`/sedra/app/invoke/${cap}`, { tenant, input, idempotency_key: crypto.randomUUID() }, H(tok))
      const ai = (cap: string, input: any) => api.post(`/sedra/agent/invoke/${cap}`, { tenant: "wsmedia", input, idempotency_key: crypto.randomUUID() }, ctx.AI)
      const code = (r: any) => r.data?.error?.details?.reason ?? r.data?.error?.code
      const pathOf = (url: string) => new URL(url).pathname
      const put = (url: string, body: Buffer | string, type: string, close = false) => api.put(pathOf(url), body, { headers: { "content-type": type, ...(close ? { connection: "close" } : {}) }, validateStatus: () => true, transformRequest: [(d: any) => d] } as any)
      async function uploadLink() {
        const r = await ai("media.upload_url.create", {})
        expect(r.data.ok).toBe(true)
        return r.data.data
      }

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        ctx.t = (await provisionTenant(c, { handle: "wsmedia", name: "WS Media", settings: { test_business: true } })).tenant
        ctx.owner = await user("owner@wsmedia.test")
        await tenants.createTenantMembers([{ tenant_id: ctx.t.id, actor_type: "user", actor_id: ctx.owner, role: "owner" }])
        ctx.tok = (await issueSession(c, ctx.owner, "email")).access_token
        const s = generateSecret("fos_ai")
        const client = await tenants.createApiClients({ name: "AI", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ["storefront:read", "storefront:write"] } })
        await tenants.createTenantMembers({ tenant_id: ctx.t.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        ctx.AI = { headers: { authorization: `Bearer ${s.token}` }, validateStatus: () => true }
      })

      it("a valid image through the upload link is stored with responsive sizes", async () => {
        const link = await uploadLink()
        const jpegWithExif = await sharp({ create: { width: 900, height: 450, channels: 3, background: "#363" } }).jpeg().withExif({ IFD0: { Copyright: "SECRET-OWNER" } }).toBuffer()
        const up = await put(link.upload_url, jpegWithExif, "image/jpeg")
        expect(up.status).toBe(200)
        expect(up.data.asset.srcset).toContain("480w")
        expect(up.data.asset.width).toBe(900)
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

    })
  },
})
