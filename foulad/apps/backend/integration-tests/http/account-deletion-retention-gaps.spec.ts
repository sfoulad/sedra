import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import crypto from "crypto"
import jwt from "jsonwebtoken"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { eraseCustomer } from "../../src/lib/foulad/customers"
import { runCustomerLifecycle, CLOSURE_NOTICE_KEY, LAST_SIGN_IN_KEY } from "../../src/lib/foulad/customer-lifecycle"
import { linkCustomerAccount } from "../../src/lib/foulad/onboarding/provisioning"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { HELPDESK_MODULE } from "../../src/modules/helpdesk"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { ONBOARDING_MODULE } from "../../src/modules/onboarding"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { mkUser, row } from "./fixtures/deletion-seed"

jest.setTimeout(600 * 1000)

/**
 * Account deletion: the retention gaps left after the safeguards (owner decision of 2026-12-24). Each test was written against the
 * safeguards head first and failed there; see docs/account-deletion.md. Real PostgreSQL, synthetic data only.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("account deletion retention gaps", () => {
      const c = () => getContainer()
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const tenants = () => c().resolve(TENANT_MODULE) as any
      const customers = () => c().resolve(Modules.CUSTOMER) as any
      const mkTenant = async () => (await tenants().createTenants({ handle: `gap${run}${++seq}`, name: "Gaps" })).id as string
      const user = (email?: string) => mkUser(c(), email ?? `gap-${run}-${++seq}@merchant.test`)
      const member = (tenant_id: string, actor_id: string, role: string, vendor_id: string | null = null) => tenants().createTenantMembers({ tenant_id, actor_type: "user", actor_id, role, vendor_id })
      const session = async (u: string) => ((await issueSession(c(), u, "email", "iPhone")) as any).access_token as string
      const del = (token: string, extra: Record<string, unknown> = {}) => api.post("/sedra/app/me/delete-request", { confirm: "DELETE", ...extra }, H(token))
      const metadata = async (u: string) => (await row(c(), `select metadata from "user" where id = ?`, [u]))[0].metadata
      const eraseAudit = async (cu: string) => (await row(c(), `select id from foulad_audit_log where capability = 'customer.account.erase' and actor_id = ?`, [cu])).length

      /** A shopper account with an email sign-in, an address and a name. */
      async function mkShopper() {
        const n = `${run}${++seq}`
        const cu = await customers().createCustomers({ email: `gapshop${n}@example.test`, first_name: `Shopper${n}`, phone: "+97333000001", has_account: true })
        await customers().createCustomerAddresses({ customer_id: cu.id, address_1: "Synthetic street" })
        const [ai] = await (c().resolve(Modules.AUTH) as any).createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: `gapshop${n}@example.test` }], app_metadata: { customer_id: cu.id } }])
        return { cu: cu.id as string, aid: ai.id as string, email: `gapshop${n}@example.test` }
      }
      const shopperToken = (p: { cu: string; aid: string }) => {
        const { http } = c().resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
        return jwt.sign({ actor_id: p.cu, actor_type: "customer", auth_identity_id: p.aid, app_metadata: { customer_id: p.cu }, sedra_amr: "email_code", auth_time: Math.floor(Date.now() / 1000) }, http.jwtSecret as string, { expiresIn: "1h" })
      }
      const shopperRow = async (id: string) => (await row(c(), `select email, first_name, phone, metadata from customer where id = ?`, [id]))[0]

      describe("eraseCustomer is atomic for every caller", () => {
        it("parallel and repeated calls write one pseudonym and one audit row", async () => {
          const s = await mkShopper()
          await Promise.all([1, 2, 3, 4, 5].map(() => eraseCustomer(c(), s.cu, "DELETE")))
          const first = await shopperRow(s.cu)
          expect(first.email).toMatch(/^erased\..+@customers\.sedra\.invalid$/)
          expect([first.first_name, first.phone]).toEqual([null, null])
          expect(first.metadata.sedra_erased_at).toBeTruthy()
          await eraseCustomer(c(), s.cu, "DELETE")
          expect((await shopperRow(s.cu)).email).toBe(first.email)
          expect(await eraseAudit(s.cu)).toBe(1)
        })

        it("a merchant deletion with delete_shopper_account, sent twice in parallel, erases the shopper account once", async () => {
          const tid = await mkTenant(), u = await user(), co = await user()
          await member(tid, u, "owner"); await member(tid, co, "owner")
          const s = await mkShopper()
          await customers().updateCustomers(s.cu, { metadata: { sedra_merchant_user_id: u } })
          await (c().resolve(Modules.USER) as any).updateUsers({ id: u, metadata: { sedra_customer_id: s.cu } })
          const token = await session(u)
          const body = { delete_shopper_account: true, shopper_token: shopperToken(s) }
          const rs = await Promise.all([del(token, body), del(token, body), del(token, body)])
          expect(rs.map((r) => r.status).filter((x) => x === 200).length).toBeGreaterThanOrEqual(1)
          for (const r of rs) expect([200, 409, 401]).toContain(r.status)
          expect(await eraseAudit(s.cu)).toBe(1)
          expect((await shopperRow(s.cu)).first_name).toBeNull()
        })

        it("the inactivity closure finishes an erasure that failed midway (the pseudonym is written, the sign-in is already gone)", async () => {
          const s = await mkShopper()
          const old = new Date(Date.now() - 800 * 86_400_000).toISOString()
          await customers().updateCustomers(s.cu, { metadata: { [LAST_SIGN_IN_KEY]: old, [CLOSURE_NOTICE_KEY]: new Date(Date.now() - 40 * 86_400_000).toISOString() } })
          const svc = customers()
          const spy = jest.spyOn(svc, "updateCustomers").mockRejectedValueOnce(new Error("injected failure"))
          try { await expect(eraseCustomer(c(), s.cu, "DELETE")).rejects.toThrow() } finally { spy.mockRestore() }
          expect((await shopperRow(s.cu)).first_name).not.toBeNull()
          // Not finished: no completion marker, and the customer is not reported as erased.
          expect((await shopperRow(s.cu)).metadata.sedra_erased_at).toBeUndefined()
          const out = await runCustomerLifecycle(c(), { env: { SEDRA_CUSTOMER_AUTH_V2: "1" }, notify: async () => undefined })
          expect(out.closed).toBeGreaterThanOrEqual(1)
          const done = await shopperRow(s.cu)
          expect([done.first_name, done.phone]).toEqual([null, null])
          expect(done.metadata.sedra_erased_at).toBeTruthy()
          expect(await eraseAudit(s.cu)).toBe(1)
        })
      })

      describe("linking a shopper account", () => {
        it("a deleted account cannot be linked, and the link never rewrites the account's other data", async () => {
          const u = await user(), s = await mkShopper()
          await (c().resolve(Modules.USER) as any).updateUsers({ id: u, metadata: { sedra_deleted_at: new Date().toISOString() } })
          await expect(linkCustomerAccount(c(), u, shopperToken(s))).rejects.toMatchObject({ details: { reason: "account_deleted" } })
          expect((await metadata(u)).sedra_customer_id).toBeUndefined()
          expect((await shopperRow(s.cu)).metadata?.sedra_merchant_user_id).toBeUndefined()
        })

        it("linking racing the deletion never leaves a link on the deleted account or a shopper pointing at it", async () => {
          for (let i = 0; i < 6; i++) {
            const tid = await mkTenant(), u = await user(), co = await user()
            await member(tid, u, "owner"); await member(tid, co, "owner")
            const s = await mkShopper()
            const token = await session(u)
            await Promise.allSettled([del(token), linkCustomerAccount(c(), u, shopperToken(s))])
            expect(await del(token).then((r) => r.status)).toBeGreaterThanOrEqual(200)
            const m = await metadata(u)
            expect(m.sedra_deleted_at).toBeTruthy()
            expect(m.sedra_customer_id).toBeUndefined()
            expect((await shopperRow(s.cu)).metadata?.sedra_merchant_user_id || "").toBe("")
          }
        })
      })

      describe("only values Sedra verified are matched", () => {
        it("an unverified identity email revokes no invitation and clears no shop contact; a verified one, with stray spaces, does", async () => {
          const tid = await mkTenant(), u = await user(`acct${run}@merchant.test`), co = await user()
          await member(tid, u, "owner"); await member(tid, co, "owner")
          const unverified = `unv${run}@example.test`, verified = `ver${run}@example.test`
          const access = c().resolve(APP_ACCESS_MODULE) as any
          await access.createAppIdentities([
            { provider: "google", subject: `g${run}`, email: unverified, email_verified: false, user_id: u },
            { provider: "apple", subject: `a${run}`, email: verified, email_verified: true, user_id: u },
          ])
          const mkInv = (email: string, t = tid) => access.createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), email, tenant_id: t, role: "viewer", status: "pending", expires_at: new Date(Date.now() + 1e9), invited_by: co })
          const otherTid = await mkTenant()
          const invUnv = await mkInv(unverified, otherTid), invVer = await mkInv(verified, otherTid)
          const onboarding = c().resolve(ONBOARDING_MODULE) as any
          const mkReg = (email: string) => onboarding.createRegistrationInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), email, expires_at: new Date(Date.now() + 1e9), created_by: co })
          const regUnv = await mkReg(unverified)
          const mk = c().resolve(MARKETPLACE_MODULE) as any
          const shopTid = await mkTenant(), shopTid2 = await mkTenant()
          const shopUnv = await mk.createVendors({ tenant_id: shopTid, handle: `u${run}${++seq}`, name: "ShopU", commission_rate: 10, contact_email: unverified })
          const shopVer = await mk.createVendors({ tenant_id: shopTid2, handle: `v${run}${++seq}`, name: "ShopV", commission_rate: 10, contact_email: `  ${verified.toUpperCase()} ` })
          await member(shopTid, u, "manager", shopUnv.id); await member(shopTid2, u, "manager", shopVer.id)
          expect((await del(await session(u))).status).toBe(200)
          const inv = async (id: string) => (await row(c(), `select email, status from foulad_invitation where id = ?`, [id]))[0]
          expect(await inv(invUnv.id)).toEqual({ email: unverified, status: "pending" })
          expect(await inv(invVer.id)).toEqual({ email: null, status: "revoked" })
          expect((await row(c(), `select email, status from foulad_registration_invitation where id = ?`, [regUnv.id]))[0]).toEqual({ email: unverified, status: "pending" })
          const contact = async (id: string) => (await row(c(), `select contact_email from foulad_vendor where id = ?`, [id]))[0].contact_email
          expect(await contact(shopUnv.id)).toBe(unverified)
          expect(await contact(shopVer.id)).toBeNull()
        })

        it("a verified phone number leaves a shop the person was seated on; an unverified profile phone or another business's shop is never touched", async () => {
          const tid = await mkTenant(), u = await user(), co = await user()
          await member(tid, u, "owner"); await member(tid, co, "owner")
          const mk = c().resolve(MARKETPLACE_MODULE) as any
          const verifiedPhone = "+97317001234", typed = "+97317009999"
          await (c().resolve(ONBOARDING_MODULE) as any).createPhoneVerifications({ user_id: u, phone_e164: verifiedPhone, provider: "test", verified_at: new Date() })
          await (c().resolve(Modules.USER) as any).updateUsers({ id: u, metadata: { sedra_profile: { phone: typed } } })
          const shopTid = await mkTenant(), shopTid2 = await mkTenant(), foreignTid = await mkTenant()
          const own = await mk.createVendors({ tenant_id: shopTid, handle: `o${run}${++seq}`, name: "Own", commission_rate: 10, phone: "+973 1700 1234" })
          const ownTyped = await mk.createVendors({ tenant_id: shopTid2, handle: `t${run}${++seq}`, name: "OwnTyped", commission_rate: 10, phone: typed })
          const foreign = await mk.createVendors({ tenant_id: foreignTid, handle: `f${run}${++seq}`, name: "Foreign", commission_rate: 10, phone: verifiedPhone })
          await member(shopTid, u, "manager", own.id); await member(shopTid2, u, "manager", ownTyped.id)
          expect((await del(await session(u))).status).toBe(200)
          const phone = async (id: string) => (await row(c(), `select phone from foulad_vendor where id = ?`, [id]))[0].phone
          expect(await phone(own.id)).toBeNull()
          expect(await phone(ownTyped.id)).toBe(typed)
          expect(await phone(foreign.id)).toBe(verifiedPhone)
        })
      })

      describe("file names and integration notice", () => {
        it("the file names the person typed on verification documents and helpdesk attachments go; other people's stay; the files stay", async () => {
          const tid = await mkTenant(), u = await user(), co = await user()
          await member(tid, u, "owner"); await member(tid, co, "owner")
          const onb = c().resolve(ONBOARDING_MODULE) as any
          const mkDoc = (by: string, filename: string) => onb.createVerificationDocuments({ verification_id: "bver_x", tenant_id: tid, requirement_key: "cr", content_type: "application/pdf", size: 1, sha256: "a".repeat(64), filename, sealed: "sealed", key_id: "k1", uploaded_by: by })
          const mine = await mkDoc(u, `Passport ${run}.pdf`), theirs = await mkDoc(co, "Licence.pdf")
          const hd = c().resolve(HELPDESK_MODULE) as any
          const conv = await hd.createHelpdeskConversations({ kind: "business_sedra", tenant_id: tid, subject: "Synthetic", category: "general", created_by_type: "person", created_by_id: u, last_message_at: new Date() })
          const mkAtt = (by: string, filename: string) => hd.createHelpdeskAttachments({ conversation_id: conv.id, tenant_id: tid, uploader_party: "business", uploaded_by: by, filename, content_type: "image/png", size: 3, sha256: "b".repeat(64), data_base64: "YWJj" })
          const attMine = await mkAtt(u, `Scan of ${run}.png`).catch((e: any) => { throw new Error(`attachment fixture: ${e.message}`) }), attTheirs = await mkAtt(co, "Receipt.png")
          expect((await del(await session(u))).status).toBe(200)
          const d = async (id: string) => (await row(c(), `select filename, sha256, sealed from foulad_verification_document where id = ?`, [id]))[0]
          expect(await d(mine.id)).toEqual({ filename: null, sha256: "a".repeat(64), sealed: "sealed" })
          expect((await d(theirs.id)).filename).toBe("Licence.pdf")
          const a = async (id: string) => (await row(c(), `select filename from foulad_helpdesk_attachment where id = ?`, [id]))[0].filename
          expect(await a(attMine.id)).toBe("file")
          expect(await a(attTheirs.id)).toBe("Receipt.png")
        })

        it("integrations the person created stay active and the business owners get one counts-only notice, once", async () => {
          const tid = await mkTenant(), u = await user(), co = await user()
          await member(tid, u, "owner"); await member(tid, co, "owner")
          const mkClient = async (kind: string) => {
            const cl = await tenants().createApiClients({ name: `${kind} ${run}${++seq}`, kind, key_prefix: crypto.randomBytes(8).toString("hex"), key_hash: "h", scopes: { scopes: [] }, created_by: u })
            await tenants().createTenantMembers({ tenant_id: tid, actor_type: "api_client", actor_id: cl.id, role: "operator" })
            return cl.id as string
          }
          const integ = await mkClient("integration"), gate = await mkClient("gateway")
          const token = await session(u)
          expect((await del(token)).status).toBe(200)
          await del(token)
          for (const id of [integ, gate]) expect((await tenants().listApiClients({ id }, { take: 1 }))[0].status).toBe("active")
          const notes = await row(c(), `select body from foulad_app_notification where user_id = ? and title = 'Integrations stay active'`, [co])
          expect(notes).toHaveLength(1)
          expect(notes[0].body).toMatch(/1 integration and 1 gateway connection/)
          const logs = await row(c(), `select result_summary from foulad_audit_log where capability = 'account.deletion.integrations_stay_active' and tenant_id = ?`, [tid])
          expect(logs.map((l) => l.result_summary)).toEqual([{ integration: 1, gateway: 1 }])
        })
      })
    })
  },
})
