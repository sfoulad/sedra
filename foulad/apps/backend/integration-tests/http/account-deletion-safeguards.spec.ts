import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import crypto from "crypto"
import jwt from "jsonwebtoken"
import { revokeCustomerSessions } from "../../src/lib/foulad/customer-auth"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { ONBOARDING_MODULE } from "../../src/modules/onboarding"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { fingerprint, mkUser, row } from "./fixtures/deletion-seed"

jest.setTimeout(600 * 1000)

/**
 * Account deletion safeguards (owner decisions of 2026-12-24): explicit linked shopper choice, preview, no ownerless business
 * through the Core Admin API, truthful refusal wording and the remaining personal data. Real PostgreSQL, synthetic data only.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("account deletion safeguards", () => {
      const c = () => getContainer()
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const tenants = () => c().resolve(TENANT_MODULE) as any
      const customers = () => c().resolve(Modules.CUSTOMER) as any
      const mkTenant = async () => (await tenants().createTenants({ handle: `saf${run}${++seq}`, name: "Safeguards" })).id as string
      const user = (email?: string) => mkUser(c(), email ?? `saf-${run}-${++seq}@merchant.test`)
      const member = (tenant_id: string, actor_id: string, role: string, vendor_id: string | null = null) => tenants().createTenantMembers({ tenant_id, actor_type: "user", actor_id, role, vendor_id })
      const session = async (u: string) => ((await issueSession(c(), u, "email", "iPhone")) as any).access_token as string
      const preview = (token: string) => api.get("/sedra/app/me/delete-request", H(token))
      const del = (token: string, extra: Record<string, unknown> = {}) => api.post("/sedra/app/me/delete-request", { confirm: "DELETE", ...extra }, H(token))
      const metadata = async (u: string) => (await row(c(), `select metadata from "user" where id = ?`, [u]))[0].metadata

      /** A person in a business that keeps another owner, with a linked shopper account that has a sign-in, an address and an order. */
      async function withShopper(o: { oneSided?: boolean } = {}) {
        const tid = await mkTenant(), u = await user(), co = await user()
        await member(tid, u, "owner"); await member(tid, co, "owner")
        const n = `${run}${++seq}`
        const cu = await customers().createCustomers({ email: `shop${n}@example.test`, first_name: `Shopper${n}`, phone: "+97333000000", metadata: { sedra_merchant_user_id: o.oneSided ? "user_someone_else" : u } })
        await customers().createCustomerAddresses({ customer_id: cu.id, address_1: "Synthetic street" })
        await (c().resolve(Modules.USER) as any).updateUsers({ id: u, metadata: { sedra_customer_id: cu.id } })
        await (c().resolve(Modules.AUTH) as any).createAuthIdentities([{ provider_identities: [{ provider: "emailpass", entity_id: `shop${n}@example.test`, provider_metadata: { password: "x" } }], app_metadata: { customer_id: cu.id } }])
        const [order] = await (c().resolve(Modules.ORDER) as any).createOrders([{ customer_id: cu.id, email: `shop${n}@example.test`, currency_code: "bhd", status: "pending", items: [{ title: "Item", quantity: 1, unit_price: 5 }] }])
        const auth = await (c().resolve(Modules.AUTH) as any).createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: `shop${n}@example.test` }], app_metadata: { customer_id: cu.id } }])
        return { tid, u, cu: cu.id as string, order: order.id as string, email: `shop${n}@example.test`, aid: auth[0].id as string }
      }
      /** A shopper token as a sign-in mints it (email code, now), with overrides for the refusal cases. */
      const shopperToken = (p: { cu: string; aid: string }, claims: Record<string, unknown> = {}, secret?: string) => {
        const { http } = c().resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
        return jwt.sign({ actor_id: p.cu, actor_type: "customer", auth_identity_id: p.aid, app_metadata: { customer_id: p.cu }, sedra_amr: "email_code", auth_time: Math.floor(Date.now() / 1000), ...claims }, secret ?? (http.jwtSecret as string), { expiresIn: "1h" })
      }
      const erase = (p: { cu: string; aid: string }) => ({ delete_shopper_account: true, shopper_token: shopperToken(p) })
      const shopper = async (id: string) => ({
        row: (await row(c(), `select email, first_name, phone, metadata from customer where id = ?`, [id]))[0],
        signIns: (await row(c(), `select 1 from auth_identity where deleted_at is null and app_metadata->>'customer_id' = ?`, [id])).length,
        addresses: (await row(c(), `select 1 from customer_address where deleted_at is null and customer_id = ?`, [id])).length,
      })

      describe("linked shopper account", () => {
        it("the preview says a linked shopper account exists and what can happen to it, and changes nothing", async () => {
          const p = await withShopper()
          const token = await session(p.u)
          const r = await preview(token)
          expect(r.status).toBe(200)
          const data = r.data.data ?? r.data
          expect(data.can_delete).toBe(true)
          expect(data.blockers).toEqual([])
          expect(data.shopper_account).toEqual({ linked: true, default: "retain", options: ["retain", "delete"] })
          expect(data.retained).toEqual(expect.arrayContaining(["orders", "invoices", "payments", "audit_log"]))
          expect((await metadata(p.u)).sedra_deleted_at).toBeUndefined()
          expect((await shopper(p.cu)).row.email).toBe(p.email)
        })

        it("a client that does not send the field still deletes; the shopper account is retained and the response says so", async () => {
          const p = await withShopper()
          const r = await del(await session(p.u))
          expect(r.status).toBe(200)
          expect((r.data.data ?? r.data).shopper_account).toBe("retained")
          const s = await shopper(p.cu)
          expect([s.row.email, s.signIns, s.addresses]).toEqual([p.email, 2, 1])
          expect(s.row.metadata?.sedra_merchant_user_id ?? null).toBeNull()
          expect((await metadata(p.u)).sedra_shopper_account).toBeUndefined()
        })

        it("delete_shopper_account erases the shopper account; its orders are unchanged", async () => {
          const p = await withShopper()
          const before = await fingerprint(c(), "order", [p.order])
          const r = await del(await session(p.u), erase(p))
          expect(r.status).toBe(200)
          expect((r.data.data ?? r.data).shopper_account).toBe("deleted")
          const s = await shopper(p.cu)
          expect(s.row.email).toMatch(/^erased\.[0-9a-f]+@customers\.sedra\.invalid$/)
          expect([s.row.first_name, s.row.phone, s.signIns, s.addresses]).toEqual([null, null, 0, 0])
          expect(s.row.metadata?.sedra_merchant_user_id ?? null).toBeNull()
          expect(await fingerprint(c(), "order", [p.order])).toBe(before)
          expect((await metadata(p.u)).sedra_shopper_account).toBeUndefined()
        })

        it("an account that points at a shopper which does not point back never erases it", async () => {
          const p = await withShopper({ oneSided: true })
          const token = await session(p.u)
          const pre = await preview(token)
          expect((pre.data.data ?? pre.data).shopper_account).toEqual({ linked: false, default: null, options: [] })
          const r = await del(token, { delete_shopper_account: true })
          expect((r.data.data ?? r.data).shopper_account).toBe("none")
          expect((await shopper(p.cu)).row.email).toBe(p.email)
        })

        it("the choice is kept when the erasure fails: the retry without the field still erases the shopper account", async () => {
          const p = await withShopper()
          const token = await session(p.u)
          const svc = customers()
          const spy = jest.spyOn(svc, "deleteCustomerAddresses").mockRejectedValue(new Error("injected"))
          // eraseCustomer tolerates a failed address list, not a failed delete.
          const first = await del(token, erase(p))
          spy.mockRestore()
          expect(first.status).toBe(409)
          expect((await shopper(p.cu)).row.email).toBe(p.email)
          const second = await del(token)
          expect(second.status).toBe(200)
          expect((second.data.data ?? second.data).shopper_account).toBe("deleted")
          expect((await shopper(p.cu)).row.email).toMatch(/^erased\./)
        })
      })

      describe("erasing the shopper account needs the shopper's own fresh, strong sign-in", () => {
        it("without it, or with a forged, foreign, stale, weak or signed-out token, nothing at all is deleted", async () => {
          const p = await withShopper(), other = await withShopper()
          const token = await session(p.u)
          const old = Math.floor(Date.now() / 1000) - 3600
          const cases: [string, Record<string, unknown>, string][] = [
            ["no token", {}, "shopper_token_required"],
            ["forged", { shopper_token: shopperToken(p, {}, "not-the-secret") }, "invalid_shopper_token"],
            ["another shopper", { shopper_token: shopperToken(other) }, "invalid_shopper_token"],
            ["old sign-in", { shopper_token: shopperToken(p, { auth_time: old }) }, "shopper_step_up_required"],
            ["no sign-in method", { shopper_token: shopperToken(p, { sedra_amr: undefined }) }, "shopper_step_up_required"],
          ]
          for (const [name, extra, reason] of cases) {
            const r = await del(token, { delete_shopper_account: true, ...extra })
            expect([name, r.status, r.data.error?.details?.reason]).toEqual([name, 403, reason])
          }
          const stale = shopperToken(p, { auth_time: Math.floor(Date.now() / 1000) - 5 })
          await revokeCustomerSessions(c(), p.cu)
          const r = await del(token, { delete_shopper_account: true, shopper_token: stale })
          expect([r.status, r.data.error?.details?.reason]).toEqual([403, "invalid_shopper_token"])
          expect((await metadata(p.u)).sedra_deleted_at).toBeUndefined()
          expect((await shopper(p.cu)).row.email).toBe(p.email)
          // Deleting only the merchant account still works, and keeps the shopper.
          const kept = await del(token)
          expect([kept.status, (kept.data.data ?? kept.data).shopper_account]).toEqual([200, "retained"])
          expect((await shopper(p.cu)).row.email).toBe(p.email)
        })

        it("a signed-out shopper token cannot make a link; a current one can", async () => {
          const u = await user()
          const p = await withShopper()
          await customers().updateCustomers(p.cu, { metadata: { sedra_merchant_user_id: "" } })
          const token = await session(u)
          const stale = shopperToken(p, { auth_time: Math.floor(Date.now() / 1000) - 5 })
          await revokeCustomerSessions(c(), p.cu)
          const link = (customer_token: string) => api.post("/sedra/app/me/customer-account", { customer_token }, H(token))
          const refused = await link(stale)
          expect([refused.status, refused.data.error?.details?.reason]).toEqual([401, "invalid_customer_token"])
          expect((await metadata(u))?.sedra_customer_id).toBeUndefined()
          expect((await link(shopperToken(p, { auth_time: Math.floor(Date.now() / 1000) + 5 }))).status).toBe(200)
        })
      })

      describe("refusal wording and preview blockers", () => {
        it("a sole business owner is told to invite another owner, not to close the business", async () => {
          const tid = await mkTenant(), u = await user()
          await member(tid, u, "owner")
          const token = await session(u)
          const pre = await preview(token)
          expect((pre.data.data ?? pre.data).blockers).toEqual([{ reason: "sole_owner", tenant_ids: [tid] }])
          const r = await del(token)
          expect(r.status).toBe(409)
          expect(r.data.error.message).toContain("only owner of a business.")
          expect(r.data.error.message).toContain("Invite another owner")
          expect(r.data.error.message).not.toContain("close the business first")
        })

        it("a sole seller-shop owner is told about the seller shop", async () => {
          const tid = await mkTenant(), u = await user(), boss = await user()
          const v = await (c().resolve(MARKETPLACE_MODULE) as any).createVendors({ tenant_id: tid, handle: `v${run}${++seq}`, name: "Shop", commission_rate: 10 })
          await member(tid, boss, "owner"); await member(tid, u, "owner", v.id)
          const r = await del(await session(u))
          expect(r.status).toBe(409)
          expect(r.data.error.message).toContain("only owner of a seller shop")
          expect(r.data.error.message).not.toContain("a business and")
          expect(r.data.error.details.vendor_ids).toEqual([v.id])
        })
      })

      describe("no ownerless business through the Core Admin API", () => {
        async function adminToken() {
          const admin = await user()
          await tenants().createPlatformAdmins({ user_id: admin })
          const { http } = c().resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
          return generateJwtToken({ actor_id: admin, actor_type: "user", auth_identity_id: `authid_${admin}`, app_metadata: { user_id: admin } }, { secret: http.jwtSecret as string, expiresIn: "1h" })
        }

        it("DELETE /admin/users/:id is refused while the person holds an owner seat, and works once the seat is gone", async () => {
          const token = await adminToken()
          const tid = await mkTenant(), u = await user(), co = await user()
          const seat = await member(tid, u, "owner"); await member(tid, co, "owner")
          const refused = await api.delete(`/admin/users/${u}`, H(token))
          expect(refused.status).toBe(409)
          expect(refused.data.error.details).toMatchObject({ reason: "holds_owner_seat", tenant_ids: [tid] })
          expect(await row(c(), `select 1 from "user" where id = ? and deleted_at is null`, [u])).toHaveLength(1)
          await tenants().deleteTenantMembers([seat.id])
          expect((await api.delete(`/admin/users/${u}`, H(token))).status).toBe(200)
        })

        it("a soft-deleted owner left behind never counts as the other owner", async () => {
          const tid = await mkTenant(), u = await user(), ghost = await user()
          await member(tid, u, "owner"); await member(tid, ghost, "owner")
          await (c().resolve(Modules.USER) as any).softDeleteUsers([ghost])
          const r = await del(await session(u))
          expect([r.status, r.data.error.details.reason]).toEqual([409, "sole_owner"])
        })
      })

      describe("remaining personal data", () => {
        it("clears the roster name and biography, the applicant's contact details on the shop, and invitations waiting for the person", async () => {
          const tid = await mkTenant(), u = await user(`pii${run}@merchant.test`), co = await user()
          await member(tid, u, "owner"); await member(tid, co, "owner")
          const email = `pii${run}@merchant.test`
          const staff = await (c().resolve(BOOKING_MODULE) as any).createBookingStaffs({ tenant_id: tid, user_id: u, display_name: "Synthetic Person", bio: "About me", title: "Stylist", location_ids: [], bookable: true })
          const access = c().resolve(APP_ACCESS_MODULE) as any
          const app = await access.createVendorApplications({ applicant_user_id: u, applicant_email: email, phone: "+97339990000", kind: "marketplace_vendor", business_name: "Kept Shop", status: "approved" })
          const vendor = await (c().resolve(MARKETPLACE_MODULE) as any).createVendors({ tenant_id: tid, handle: `k${run}${++seq}`, name: "Kept Shop", commission_rate: 10, contact_email: email, phone: "+97339990000", commercial_registration: "CR-1", metadata: { approval_application_id: app.id } })
          const mk = c().resolve(MARKETPLACE_MODULE) as any
          // Another business that lists the same address, and a shop where the person only held a seat.
          const otherTid = await mkTenant(), seatTid = await mkTenant()
          const foreign = await mk.createVendors({ tenant_id: otherTid, handle: `f${run}${++seq}`, name: "Foreign", commission_rate: 10, contact_email: email })
          const seated = await mk.createVendors({ tenant_id: seatTid, handle: `s${run}${++seq}`, name: "Seated", commission_rate: 10, contact_email: email })
          await member(seatTid, u, "manager", seated.id)
          const onboarding = c().resolve(ONBOARDING_MODULE) as any
          const inv = await onboarding.createRegistrationInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), email, phone_e164: "+97339990000", expires_at: new Date(Date.now() + 1e9), created_by: co })

          expect((await del(await session(u))).status).toBe(200)

          const [s] = await row(c(), `select display_name, bio, title, bookable, status from foulad_booking_staff where id = ?`, [staff.id])
          // Owner requirement (#448): a deleted person's profile is unbookable; status stays so history and reports are unchanged.
          expect(s).toEqual({ display_name: "Former team member", bio: null, title: "Stylist", bookable: false, status: "active" })
          const [v] = await row(c(), `select name, contact_email, phone, commercial_registration from foulad_vendor where id = ?`, [vendor.id])
          expect(v).toEqual({ name: "Kept Shop", contact_email: null, phone: null, commercial_registration: "CR-1" })
          const contacts = async (id: string) => (await row(c(), `select contact_email from foulad_vendor where id = ?`, [id]))[0].contact_email
          expect(await contacts(foreign.id)).toBe(email)
          expect(await contacts(seated.id)).toBeNull()
          expect((await metadata(u)).sedra_deleted_vendor_seats).toBeUndefined()
          const [i] = await row(c(), `select email, phone_e164, status from foulad_registration_invitation where id = ?`, [inv.id])
          expect(i).toEqual({ email: null, phone_e164: null, status: "revoked" })
        })
      })
    })
  },
})
