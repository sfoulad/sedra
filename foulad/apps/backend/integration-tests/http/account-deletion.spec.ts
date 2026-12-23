import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { acceptInvitation, issueSession, PROVEN_EMAIL_AT_KEY } from "../../src/lib/foulad/app-auth"
import { resumeAccountDeletions } from "../../src/lib/foulad/profile"
import { PROVEN_EMAIL_KEY } from "../../src/lib/foulad/identity-policy"
import { generateInviteCode } from "../../src/lib/foulad/invites"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { BILLING_MODULE } from "../../src/modules/billing"
import { ONBOARDING_MODULE } from "../../src/modules/onboarding"

jest.setTimeout(240 * 1000)

/**
 * Account deletion (Sedra app): a marketplace vendor seat is not a business owner, the only genuine owner cannot
 * delete (nor be removed or demoted), concurrent changes never leave a business without one, personal data goes,
 * business, financial and audit records stay unchanged and readable.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Account deletion safeguards", () => {
      let shop: any
      let other: any
      let n = 0
      const svc = (k: string): any => getContainer().resolve(k)
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })

      async function person(metadata: Record<string, unknown> = {}) {
        const email = `p${++n}@gulf.bh`
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email, first_name: "Nora", last_name: "Ali", metadata }] } as any })
        const id = result[0].id as string
        const s = await issueSession(getContainer(), id, "email", "Nora's iPhone")
        return { id, email, token: s.access_token as string }
      }
      const seat = async (tenantId: string, userId: string, role = "owner", vendorId: string | null = null) =>
        svc(TENANT_MODULE).createTenantMembers({ tenant_id: tenantId, actor_type: "user", actor_id: userId, role, vendor_id: vendorId })
      const genuineOwners = async (tenantId: string) =>
        (await svc(TENANT_MODULE).listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: "owner" }, { take: 50 })).filter((m: any) => !m.vendor_id).map((m: any) => m.actor_id)
      // Each call from its own address: the route's per-address rate limit (20 a minute) is not what is under test.
      const del = (token: string) => api.post("/sedra/app/me/delete-request", { confirm: "DELETE" }, { ...H(token), headers: { ...H(token).headers, "x-forwarded-for": `198.51.100.${(++n % 250) + 1}` } })
      const invoke = (token: string, capability: string, input: any, tenant: string) =>
        api.post(`/sedra/app/invoke/${capability}`, { tenant, input, idempotency_key: `it-del-${++n}-${Date.now()}` }, H(token))

      beforeEach(async () => {
        shop = (await provisionTenant(getContainer(), { handle: `del${++n}`, name: "Gulf Shop" })).tenant
        other = (await provisionTenant(getContainer(), { handle: `oth${++n}`, name: "Other Shop" })).tenant
      })

      it("vendor seats do not count: the only genuine owner is refused, with any number of vendor owners", async () => {
        const owner = await person(), vendor = await person()
        await seat(shop.id, owner.id)
        await seat(shop.id, vendor.id, "owner", "vend_1")
        const r = await del(owner.token)
        expect(r.status).toBe(409)
        expect(r.data.error.details).toMatchObject({ reason: "sole_owner", tenant_ids: [shop.id] })
        expect(r.data.error.message).not.toMatch(/close/i)
        expect(await genuineOwners(shop.id)).toEqual([owner.id])
      })

      it("a user who only holds a vendor seat (even the business's only 'owner' row) can delete their account", async () => {
        const vendor = await person()
        await seat(shop.id, vendor.id, "owner", "vend_1")
        expect((await del(vendor.token)).status).toBe(200)
        expect(await svc(TENANT_MODULE).listTenantMembers({ actor_id: vendor.id })).toHaveLength(0)
      })

      it("with a second genuine owner the account is deleted and no other business changes", async () => {
        const a = await person(), b = await person(), elsewhere = await person()
        await seat(shop.id, a.id)
        await seat(shop.id, b.id)
        await seat(other.id, elsewhere.id)
        await seat(other.id, b.id, "manager")
        expect((await del(a.token)).status).toBe(200)
        expect(await genuineOwners(shop.id)).toEqual([b.id])
        expect(await genuineOwners(other.id)).toEqual([elsewhere.id])
        expect(await svc(TENANT_MODULE).listTenantMembers({ tenant_id: other.id, actor_type: "user" })).toHaveLength(2)
      })

      it("sole owner of one of several businesses: refused, nothing removed", async () => {
        const a = await person(), b = await person()
        await seat(shop.id, a.id)
        await seat(shop.id, b.id)
        await seat(other.id, a.id)
        const r = await del(a.token)
        expect(r.status).toBe(409)
        expect(r.data.error.details.tenant_ids).toEqual([other.id])
        expect(await svc(TENANT_MODULE).listTenantMembers({ actor_type: "user", actor_id: a.id })).toHaveLength(2)
      })

      it("two owners deleting at once: exactly one succeeds", async () => {
        for (let round = 0; round < 3; round++) {
          const t = (await provisionTenant(getContainer(), { handle: `race${++n}`, name: "Race" })).tenant
          const a = await person(), b = await person()
          await seat(t.id, a.id)
          await seat(t.id, b.id)
          const res = await Promise.all([del(a.token), del(b.token)])
          expect(res.map((r: any) => r.status).sort()).toEqual([200, 409])
          expect(await genuineOwners(t.id)).toHaveLength(1)
        }
      })

      it.each(["team.members.set_role", "team.members.remove", "delete"])("owners acting on each other at once (%s) leave one", async (change) => {
        for (let round = 0; round < 3; round++) {
          const t = (await provisionTenant(getContainer(), { handle: `mut${++n}`, name: "Mutual" })).tenant
          const a = await person(), b = await person()
          const ma = await seat(t.id, a.id), mb = await seat(t.id, b.id)
          const capability = change === "team.members.remove" ? change : "team.members.set_role"
          const input = (member_id: string) => (change === "team.members.remove" ? { member_id } : { member_id, role: "manager" })
          await Promise.all([
            change === "delete" ? del(a.token) : invoke(a.token, capability, input(mb.id), t.id),
            invoke(b.token, capability, input(ma.id), t.id),
          ])
          expect((await genuineOwners(t.id)).length).toBeGreaterThanOrEqual(1)
        }
      })

      it("an invitation cannot turn the only genuine owner into a vendor seat or a lower role", async () => {
        const a = await person(), vendor = await person()
        await seat(shop.id, a.id)
        await seat(shop.id, vendor.id, "owner", "vend_1")
        for (const [role, vendor_id] of [["owner", "vend_2"], ["manager", null]] as const) {
          const inv = await svc(APP_ACCESS_MODULE).createInvitations({ code_hash: generateInviteCode().hash, email: a.email, tenant_id: shop.id, vendor_id, role, expires_at: new Date(Date.now() + 864e5), invited_by: "user_x" })
          await expect(acceptInvitation(getContainer(), inv, a.id)).rejects.toMatchObject({ details: { reason: "last_owner" } })
        }
        expect(await genuineOwners(shop.id)).toEqual([a.id])
      })

      it("the platform console cannot remove or demote the only genuine owner, and can remove a vendor seat", async () => {
        const admin = await person(), a = await person(), vendor = await person()
        await svc(TENANT_MODULE).createPlatformAdmins([{ user_id: admin.id }])
        await seat(shop.id, a.id)
        await seat(shop.id, vendor.id, "owner", "vend_1")
        const post = (userId: string, body: any) => api.post(`/sedra/app/admin/users/${userId}/memberships`, { tenant: shop.id, ...body }, H(admin.token))
        for (const body of [{ remove: true }, { role: "manager" }]) {
          const r = await post(a.id, body)
          expect(r.status).toBe(409)
          expect(r.data.error.details).toMatchObject({ reason: "last_owner" })
        }
        expect((await post(vendor.id, { remove: true })).status).toBe(200)
        expect(await genuineOwners(shop.id)).toEqual([a.id])
      })

      it("an invitation accepted while the account is being deleted gives no seat", async () => {
        const a = await person(), b = await person()
        await seat(shop.id, a.id, "manager")
        await seat(other.id, b.id)
        const inv = await svc(APP_ACCESS_MODULE).createInvitations({ code_hash: generateInviteCode().hash, email: a.email, tenant_id: other.id, vendor_id: null, role: "owner", expires_at: new Date(Date.now() + 864e5), invited_by: b.id })
        const tenants = svc(TENANT_MODULE)
        const original = tenants.deleteTenantMembers.bind(tenants)
        let accept: Promise<any> = Promise.resolve()
        const spy = jest.spyOn(tenants, "deleteTenantMembers").mockImplementationOnce(async (...args: any[]) => {
          accept = acceptInvitation(getContainer(), inv, a.id).then(() => "accepted", (e) => e.details?.reason)
          await new Promise((r) => setTimeout(r, 1500))
          return original(...args)
        })
        expect((await del(a.token)).status).toBe(200)
        spy.mockRestore()
        expect(await accept).toBe("account_deleted")
        expect(await tenants.listTenantMembers({ actor_type: "user", actor_id: a.id })).toHaveLength(0)
        expect(await genuineOwners(other.id)).toEqual([b.id])
      })

      it("a deletion asked while a seat is being given waits for it, and removes it", async () => {
        const a = await person(), b = await person()
        await seat(other.id, b.id)
        const inv = await svc(APP_ACCESS_MODULE).createInvitations({ code_hash: generateInviteCode().hash, email: a.email, tenant_id: other.id, vendor_id: null, role: "owner", expires_at: new Date(Date.now() + 864e5), invited_by: b.id })
        const tenants = svc(TENANT_MODULE)
        const original = tenants.createTenantMembers.bind(tenants)
        let deletion: Promise<any> = Promise.resolve()
        const spy = jest.spyOn(tenants, "createTenantMembers").mockImplementationOnce(async (...args: any[]) => {
          deletion = del(a.token)
          await new Promise((r) => setTimeout(r, 1500))
          return original(...args)
        })
        await acceptInvitation(getContainer(), inv, a.id)
        spy.mockRestore()
        expect((await deletion).status).toBe(200)
        expect(await tenants.listTenantMembers({ actor_type: "user", actor_id: a.id })).toHaveLength(0)
        expect(await genuineOwners(other.id)).toEqual([b.id])
      })

      it("a failure after the sessions are revoked is completed without the person's session", async () => {
        const a = await person({ sedra_profile: { display_name: "Nora" } }), b = await person()
        await seat(shop.id, a.id)
        await seat(shop.id, b.id)
        const access = svc(APP_ACCESS_MODULE)
        const spy = jest.spyOn(access, "listUsernames").mockRejectedValueOnce(new Error("injected"))
        expect((await del(a.token)).status).toBe(500)
        spy.mockRestore()
        expect((await del(a.token)).status).toBe(401)
        expect(await resumeAccountDeletions(getContainer(), 0)).toEqual({ pending: 1, completed: 1, failed: 0 })
        const [u] = await svc(Modules.USER).listUsers({ id: a.id }, { take: 1 })
        expect(u).toMatchObject({ first_name: null, last_name: null })
        expect(u.email).toMatch(/@users\.sedra\.invalid$/)
        expect(Object.keys(u.metadata)).toEqual(["sedra_deleted_at"])
        expect((await access.listAppSessions({ user_id: a.id })).map((s: any) => s.device_name)).toEqual([null])
        expect(await resumeAccountDeletions(getContainer(), 0)).toMatchObject({ pending: 0 })
      })

      it("a half-deleted account does not count as an owner, and its own retry finishes the deletion", async () => {
        const a = await person(), b = await person()
        await seat(shop.id, a.id)
        await seat(shop.id, b.id)
        const spy = jest.spyOn(svc(TENANT_MODULE), "deleteTenantMembers").mockRejectedValueOnce(new Error("injected"))
        expect((await del(a.token)).status).toBe(500)
        spy.mockRestore()
        const r = await del(b.token)
        expect(r.status).toBe(409)
        expect(r.data.error.details).toMatchObject({ reason: "sole_owner" })
        expect((await del(a.token)).status).toBe(200)
        expect(await genuineOwners(shop.id)).toEqual([b.id])
        expect(await svc(TENANT_MODULE).listTenantMembers({ actor_type: "user", actor_id: a.id })).toHaveLength(0)
      })

      it("removes the account's personal data and leaves business, financial and audit records unchanged", async () => {
        const a = await person({
          sedra_profile: { display_name: "Nora", phone: "+97333000000", preferences: { notifications: { orders: false } } },
          [PROVEN_EMAIL_KEY]: "nora@gulf.bh", [PROVEN_EMAIL_AT_KEY]: new Date().toISOString(), sedra_qa_identity: false,
        })
        const b = await person()
        await seat(shop.id, a.id)
        await seat(shop.id, b.id)
        const access = svc(APP_ACCESS_MODULE)
        const uname = await access.createUsernames({ key: `nora${++n}`, username: `Nora${n}`, owner_type: "person", owner_id: a.id, discoverable: true, claimed_at: new Date() })
        const inv = await access.createInvitations({ code_hash: generateInviteCode().hash, email: a.email, tenant_id: shop.id, vendor_id: null, role: "owner", status: "accepted", accepted_by: a.id, accepted_at: new Date(), expires_at: new Date(Date.now() + 864e5), invited_by: b.id })
        const phone = await svc(ONBOARDING_MODULE).createPhoneVerifications({ user_id: a.id, phone_e164: "+97333000000", provider: "firebase", verified_at: new Date() })
        const auth = await svc(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "emailpass", entity_id: a.email }], app_metadata: { user_id: a.id } })

        const order = (await svc(Modules.ORDER).createOrders([{ email: "shopper@example.com", currency_code: "bhd", status: "pending", items: [{ title: "x", quantity: 1, unit_price: 5 }] }]))[0]
        const pay = await svc(MERCHANT_PAYMENTS_MODULE).createPaymentRecords({ tenant_id: shop.id, target_type: "order", target_id: order.id, kind: "payment", method: "cash", amount: 5, currency_code: "bhd", received_at: new Date(), recorded_by: a.id, recorded_by_name: "Nora Ali" })
        const invoice = await svc(BILLING_MODULE).createBillingInvoices({ tenant_id: shop.id, account_id: "bac_1", number: `INV-${n}`, period: "2026-12", currency_code: "bhd", lines: [], subtotal: "1.000", tax: "0.100", total: "1.100", created_by: a.id })
        const gov = svc(AGENT_GOVERNANCE_MODULE)
        const log = await gov.createAuditLogs({ actor_type: "user", actor_id: a.id, tenant_id: shop.id, capability: "payments.record", action_class: "sensitive", status: "success", channel: "app", input_redacted: {}, result_summary: null, duration_ms: 0 })
        const records = async () => JSON.parse(JSON.stringify([
          await svc(Modules.ORDER).listOrders({ id: order.id }, { relations: ["items"] }),
          await svc(MERCHANT_PAYMENTS_MODULE).listPaymentRecords({ id: pay.id }),
          await svc(BILLING_MODULE).listBillingInvoices({ id: invoice.id }),
          await gov.listAuditLogs({ id: log.id }),
        ]))
        const before = await records()
        expect(before.map((r: any) => r.length)).toEqual([1, 1, 1, 1])

        expect((await del(a.token)).status).toBe(200)

        const [u] = await svc(Modules.USER).listUsers({ id: a.id }, { take: 1 })
        expect(u).toMatchObject({ first_name: null, last_name: null, avatar_url: null })
        expect(u.email).toMatch(/@users\.sedra\.invalid$/)
        expect(Object.keys(u.metadata).sort()).toEqual(["sedra_deleted_at", "sedra_qa_identity"])
        expect(await access.listAppIdentities({ user_id: a.id })).toHaveLength(0)
        expect((await access.listAppSessions({ user_id: a.id })).map((s: any) => [s.device_name, !!s.revoked_at])).toEqual([[null, true]])
        expect((await access.listUsernames({ id: uname.id }))[0]).toMatchObject({ owner_id: null, previous_owner_id: a.id })
        expect((await access.listInvitations({ id: inv.id }))[0]).toMatchObject({ email: null, status: "accepted", accepted_by: a.id })
        expect((await svc(ONBOARDING_MODULE).listPhoneVerifications({ id: phone.id }))[0]).toMatchObject({ status: "revoked", reason: "account_deleted" })
        expect(await svc(Modules.AUTH).listAuthIdentities({ id: auth.id })).toHaveLength(0)

        expect(await records()).toEqual(before)
        expect(await gov.listAuditLogs({ actor_id: a.id, capability: "me.account.delete" })).toHaveLength(1)
      })
    })
  },
})
