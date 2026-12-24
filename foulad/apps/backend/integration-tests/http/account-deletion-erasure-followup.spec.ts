import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import crypto from "crypto"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { linkIdentToCustomer, mintCustomerToken, signInIdentity, type Ident } from "../../src/lib/foulad/customer-auth"
import { claimEarlierAccount } from "../../src/lib/foulad/customer-claim"
import { runCustomerLifecycle, HOLD_KEY } from "../../src/lib/foulad/customer-lifecycle"
import { eraseCustomer } from "../../src/lib/foulad/customers"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { HELPDESK_MODULE } from "../../src/modules/helpdesk"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { mkUser, row } from "./fixtures/deletion-seed"

jest.setTimeout(600 * 1000)
process.env.SEDRA_TRUSTED_IP_HEADER = "x-test-ip"
let ipSeq = 0
const testIp = () => `10.77.${(++ipSeq >> 8) & 255}.${ipSeq & 255}`
const ON = { SEDRA_CUSTOMER_AUTH_V2: "1" }

/** Account deletion follow-up to the independent review (docs/account-deletion.md). Real PostgreSQL, synthetic data only. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("account deletion erasure follow-up", () => {
      const c = () => getContainer()
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0
      const customers = () => c().resolve(Modules.CUSTOMER) as any
      const auth = () => c().resolve(Modules.AUTH) as any
      const access = () => c().resolve(APP_ACCESS_MODULE) as any

      async function mkShopper() {
        const email = `fu${run}${++seq}@example.test`
        const cu = await customers().createCustomers({ email, first_name: `Shopper${seq}`, has_account: true })
        await auth().createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: email }], app_metadata: { customer_id: cu.id } }])
        return { cu: cu.id as string, email }
      }
      const shopperRow = async (id: string) => (await row(c(), `select email, first_name, metadata from customer where id = ?`, [id]))[0]
      const methods = async (cu: string) => (await row(c(), `select id from auth_identity where deleted_at is null and app_metadata->>'customer_id' = ?`, [cu])).length
      const ident = (n = ++seq): Ident => ({ provider: "sedra_google", subject: `g${run}${n}`, email: `g${run}${n}@gmail.com`, emailVerified: true, emailAuthoritative: true, privateRelay: false })
      const reason = (p: Promise<unknown>) => p.then(() => "linked", (e: any) => e?.details?.reason ?? String(e))
      /** An erasure that fails after the sign-in methods are gone, with the name and email still there. */
      async function failedErasure() {
        const s = await mkShopper()
        const spy = jest.spyOn(customers(), "updateCustomers").mockRejectedValueOnce(new Error("injected failure"))
        try { await expect(eraseCustomer(c(), s.cu, "DELETE")).rejects.toThrow() } finally { spy.mockRestore() }
        expect(await methods(s.cu)).toBe(0)
        expect((await shopperRow(s.cu)).email).toBe(s.email)
        return s
      }

      it("finishes a self-erasure that failed midway and never had a closure notice; a held account waits", async () => {
        const s = await failedErasure(), held = await failedErasure()
        await customers().updateCustomers(held.cu, { metadata: { [HOLD_KEY]: true } })
        const out = await runCustomerLifecycle(c(), { env: ON, notify: async () => undefined })
        expect(out.erasures_finished).toBeGreaterThanOrEqual(1)
        const done = await shopperRow(s.cu)
        expect(done.first_name).toBeNull()
        expect(done.email).toMatch(/^erased\./)
        expect(done.metadata.sedra_erased_at).toBeTruthy()
        expect(done.metadata.sedra_closed_reason).toBeUndefined()
        expect((await shopperRow(held.cu)).email).toBe(held.email)
      })

      it("refuses to add a sign-in method to an account whose erasure has started", async () => {
        const s = await failedErasure()
        expect(await reason(linkIdentToCustomer(c(), s.cu, ident()))).toBe("account_deletion_in_progress")
        expect(await methods(s.cu)).toBe(0)
      })

      it("an erasure that runs between the link's check and its write leaves no sign-in method behind", async () => {
        const s = await mkShopper()
        const svc = auth()
        const original = svc.createAuthIdentities.bind(svc)
        let arrived!: () => void, release!: () => void
        const at = new Promise<void>((r) => (arrived = r)), gate = new Promise<void>((r) => (release = r))
        const spy = jest.spyOn(svc, "createAuthIdentities").mockImplementationOnce(async (...a: any[]) => { arrived(); await gate; return original(...a) })
        try {
          const link = reason(linkIdentToCustomer(c(), s.cu, ident()))
          await at
          await eraseCustomer(c(), s.cu, "DELETE")
          release()
          expect(await link).toBe("account_deletion_in_progress")
        } finally { release(); spy.mockRestore() }
        expect(await methods(s.cu)).toBe(0)
      })

      it("an erased account cannot be linked", async () => {
        const s = await mkShopper()
        await eraseCustomer(c(), s.cu, "DELETE")
        expect(await reason(signInIdentity(c(), ident(), s.cu))).toBe("account_deletion_in_progress")
        expect(await methods(s.cu)).toBe(0)
      })

      it("the earlier-account claim never joins an account that is being erased", async () => {
        const target = await failedErasure(), mine = await mkShopper()
        const [ai] = await auth().listAuthIdentities({ app_metadata: { customer_id: mine.cu } })
        const authorization = `Bearer ${mintCustomerToken(c(), mine.cu, ai.id, "sedra_email").token}`
        const spy = jest.spyOn(auth(), "authenticate").mockResolvedValue({ success: true, authIdentity: { app_metadata: { customer_id: target.cu } } } as any)
        try {
          expect(await reason(claimEarlierAccount(c(), mine.cu, authorization, ai.id, { kind: "password", email: target.email, password: "x" }))).toBe("account_deletion_in_progress")
        } finally { spy.mockRestore() }
        expect([await methods(target.cu), await methods(mine.cu)]).toEqual([0, 1])
      })

      it("an erasure that begins while a claim is moving data is run again over what arrived", async () => {
        const mine = await mkShopper()
        const target = { cu: (await customers().createCustomers({ email: `late${run}@example.test`, has_account: true })).id as string, email: `late${run}@example.test` }
        const [ai] = await auth().listAuthIdentities({ app_metadata: { customer_id: mine.cu } })
        const authorization = `Bearer ${mintCustomerToken(c(), mine.cu, ai.id, "sedra_email").token}`
        const svc = customers()
        const soft = svc.softDeleteCustomers.bind(svc)
        const password = jest.spyOn(auth(), "authenticate").mockResolvedValue({ success: true, authIdentity: { app_metadata: { customer_id: target.cu } } } as any)
        // The erasure runs after the sign-in method moved; an address that lands after it listed them must not survive.
        const spy = jest.spyOn(svc, "softDeleteCustomers").mockImplementationOnce(async (...a: any[]) => {
          await eraseCustomer(c(), target.cu, "DELETE")
          await customers().createCustomerAddresses({ customer_id: target.cu, address_1: "Synthetic late street" })
          return soft(...a)
        })
        try {
          expect(await reason(claimEarlierAccount(c(), mine.cu, authorization, ai.id, { kind: "password", email: target.email, password: "x" }))).toBe("account_deletion_in_progress")
        } finally { spy.mockRestore(); password.mockRestore() }
        expect(await methods(target.cu)).toBe(0)
        expect(await row(c(), `select id from customer_address where customer_id = ? and deleted_at is null`, [target.cu])).toEqual([])
      })

      it("merchant deletion matches invitations and contact data only on proved addresses", async () => {
        const tenants = c().resolve(TENANT_MODULE) as any
        const tid = (await tenants.createTenants({ handle: `fu${run}${++seq}`, name: "Follow" })).id as string
        const legacy = `legacy${run}@example.test`, third = `third${run}@example.test`, proved = `proved${run}@gmail.com`
        const u = await mkUser(c(), legacy), co = await mkUser(c(), `co${run}@merchant.test`)
        await tenants.createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: u, role: "owner", vendor_id: null })
        await tenants.createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: co, role: "owner", vendor_id: null })
        // A legacy account: created by a third-party sign-in that proved nothing about the account's address.
        await access().createAppIdentities({ provider: "google", subject: `l${run}`, email: legacy, email_verified: false, user_id: u })
        await access().createAppIdentities({ provider: "google", subject: `t${run}`, email: third, email_verified: false, user_id: u })
        await access().createAppIdentities({ provider: "google", subject: `p${run}`, email: proved, email_verified: true, user_id: u })
        const invite = async (email: string) => (await access().createInvitations({ tenant_id: tid, email, role: "operator", status: "pending", invited_by: co, code_hash: crypto.randomBytes(16).toString("hex"), expires_at: new Date(Date.now() + 86_400_000) })).id as string
        const ids = { legacy: await invite(legacy), third: await invite(third), proved: await invite(proved) }
        const token = ((await issueSession(c(), u, "email", "iPhone")) as any).access_token
        const res = await api.post("/sedra/app/me/delete-request", { confirm: "DELETE" }, { headers: { authorization: `Bearer ${token}`, "x-test-ip": testIp() }, validateStatus: () => true })
        expect(res.status).toBe(200)
        const at = async (id: string) => (await row(c(), `select email, status from foulad_invitation where id = ?`, [id]))[0]
        expect(await at(ids.legacy)).toEqual({ email: legacy, status: "pending" })
        expect(await at(ids.third)).toEqual({ email: third, status: "pending" })
        expect(await at(ids.proved)).toEqual({ email: null, status: "revoked" })
      })

      it("clears the erased shopper's name from support messages and history; the text and staff names stay", async () => {
        const s = await mkShopper(), other = await mkShopper()
        const help = c().resolve(HELPDESK_MODULE) as any
        const actor = (id: string) => ({ type: "customer", id, display_name: "Synthetic Shopper", side: "customer" })
        const conv = await help.createHelpdeskConversations({ kind: "customer_business", tenant_id: "ten_fu", customer_id: s.cu, subject: "s", category: "general", created_by_type: "customer", created_by_id: s.cu, last_message_at: new Date(), history: [{ type: "status", from: null, to: "open", actor: actor(s.cu) }, { type: "priority", from: "low", to: "high", actor: { type: "person", id: "user_staff", display_name: "Staff" } }] })
        const msg = (sender_type: string, sender_id: string) => help.createHelpdeskMessages({ conversation_id: conv.id, tenant_id: "ten_fu", sender_party: sender_type === "customer" ? "customer" : "business", sender_type, sender_id, sender_name: "A Name", text: "kept" })
        const mine = await msg("customer", s.cu), staff = await msg("person", "user_staff"), theirs = await msg("customer", other.cu)
        await eraseCustomer(c(), s.cu, "DELETE")
        const m = async (id: string) => (await row(c(), `select sender_name, text from foulad_helpdesk_message where id = ?`, [id]))[0]
        expect(await m(mine.id)).toEqual({ sender_name: null, text: "kept" })
        expect((await m(staff.id)).sender_name).toBe("A Name")
        expect((await m(theirs.id)).sender_name).toBe("A Name")
        const [{ history }] = await row(c(), `select history from foulad_helpdesk_conversation where id = ?`, [conv.id])
        expect(history.map((h: any) => h.actor.display_name)).toEqual([null, "Staff"])
        expect(history.map((h: any) => h.to)).toEqual(["open", "high"])
      })
    })
  },
})
