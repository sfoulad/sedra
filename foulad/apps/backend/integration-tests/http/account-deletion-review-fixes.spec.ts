import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import crypto from "crypto"
import { appActor } from "../../src/lib/foulad/app-auth"
import { deleteMyAccount } from "../../src/lib/foulad/profile"
import { linkCustomerAccount } from "../../src/lib/foulad/onboarding/provisioning"
import { mintCustomerToken, revokeCustomerSessions } from "../../src/lib/foulad/customer-auth"
import { eraseCustomer, platformCustomer } from "../../src/lib/foulad/customers"
import { runCustomerLifecycle, LAST_SIGN_IN_KEY, CLOSURE_NOTICE_KEY } from "../../src/lib/foulad/customer-lifecycle"
import { meetsShopperDeleteGate } from "../../src/lib/foulad/step-up"
import { finishAccountDeletion } from "../../src/lib/foulad/profile"
import { acceptInvitation, issueSession } from "../../src/lib/foulad/app-auth"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { HELPDESK_MODULE } from "../../src/modules/helpdesk"
import { ONBOARDING_MODULE } from "../../src/modules/onboarding"
import { seedPerson } from "./fixtures/deletion-seed"

jest.setTimeout(900 * 1000)

/**
 * Independent review of #447 (F1 to F4): shopper erasure exactly once under parallel requests, the shopper's own step-up for erasing the shopper
 * account from a merchant request, booking staff effects (title, specialties, owner notice with counts), vendor phone and helpdesk file names.
 * Synthetic data only.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("account deletion review fixes (F1 to F4)", () => {
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0
      const cx = () => getContainer() as any
      const pg = () => cx().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const tenants = () => cx().resolve(TENANT_MODULE) as any
      const row = async (sql: string, args: any[] = []) => (await pg().raw(sql, args)).rows as any[]
      // Production runs with D15 on (the flag unset means on): the old-sign-in cases use that. The legacy rule (flag "0": only phone sessions need a strong sign-in) is tested separately.
      const withFlag = async <T>(v: string | undefined, fn: () => Promise<T>) => {
        const prev = process.env.SEDRA_CUSTOMER_AUTH_V2
        if (v === undefined) delete process.env.SEDRA_CUSTOMER_AUTH_V2; else process.env.SEDRA_CUSTOMER_AUTH_V2 = v
        try { return await fn() } finally { if (prev === undefined) delete process.env.SEDRA_CUSTOMER_AUTH_V2; else process.env.SEDRA_CUSTOMER_AUTH_V2 = prev }
      }

      async function mkUser() {
        const { result } = await createUsersWorkflow(cx()).run({ input: { users: [{ email: `rv-${run}-${++seq}@merchant.test` }] } as any })
        return result[0].id as string
      }
      async function person(label: string) {
        const tid = (await tenants().createTenants({ handle: `rv${run}${label}${++seq}`, name: `Review ${label}` })).id as string
        const co = await mkUser()
        await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: co, role: "owner" })
        const marker = `zqv${run}${++seq}`
        const p = await seedPerson(cx(), { tid, coOwner: co, marker, other: `zqw${run}${seq}` })
        return { tid, co, marker, p }
      }
      const strongMeta = (cid: string, ageMs = 0) => ({ sedra_customer_link_strength: "strong", sedra_customer_link_at: new Date().toISOString(), sedra_customer_link_auth_at: new Date(Date.now() - ageMs).toISOString(), sedra_customer_link_customer: cid })
      const customer = async (id: string) => (await row(`select email, metadata from customer where id = ?`, [id]))[0]
      const metaOf = async (u: string) => ((await row(`select metadata from "user" where id = ?`, [u]))[0].metadata ?? {}) as Record<string, any>
      const setMeta = (u: string, o: Record<string, any>) => row(`update "user" set metadata = coalesce(metadata, '{}'::jsonb) || ?::jsonb where id = ?`, [JSON.stringify(o), u])
      const dropMeta = (u: string, ...ks: string[]) => row(`update "user" set metadata = metadata - ?::text[] where id = ?`, [ks, u])
      /** The person's request, through the same function the route calls. */
      const delFn = async (token: string, opts: { deleteShopperAccount?: boolean } = {}, actor?: any) => {
        try {
          const a = actor ?? (await appActor(cx(), `Bearer ${token}`, { allowDeleted: true }))
          return { status: 200, reason: undefined as string | undefined, details: undefined as any, data: await deleteMyAccount(cx(), a.actor as any, a.sessionId, "DELETE", undefined, opts) as any }
        } catch (e: any) {
          return { status: e.status as number, reason: e.details?.reason as string | undefined, details: e.details, data: null as any }
        }
      }
      const erased = (cid: string) => row(`select 1 from foulad_audit_log where capability = 'customer.account.erase' and actor_id = ?`, [cid])
      /** An email-method shopper account (what a signed-in shopper has) and a token minted by the real mint. */
      async function shopper(email: string) {
        const [cu] = await cx().resolve(Modules.CUSTOMER).createCustomers([{ email, has_account: true }])
        const ai = await cx().resolve(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "sedra_email", entity_id: email, user_metadata: { email, email_verified: true } }], app_metadata: { customer_id: cu.id } } as any)
        const aid = (Array.isArray(ai) ? ai[0] : ai).id as string
        return { id: cu.id as string, ai: aid, token: (ageS = 0) => mintCustomerToken(cx(), cu.id, aid, "sedra_email", { auth_time: Math.floor(Date.now() / 1000) - ageS }).token as string }
      }
      /** A merchant person with a fresh session, no seeded link: the test links it itself. */
      async function bare(label: string) {
        const tid = (await tenants().createTenants({ handle: `rb${run}${label}${++seq}`, name: `Bare ${label}` })).id as string
        const co = await mkUser(), u = await mkUser()
        await tenants().createTenantMembers([{ tenant_id: tid, actor_type: "user", actor_id: co, role: "owner" }, { tenant_id: tid, actor_type: "user", actor_id: u, role: "owner" }])
        const s: any = await require("../../src/lib/foulad/app-auth").issueSession(cx(), u, "email", "iPhone")
        return { tid, co, u, access: s.access_token as string }
      }
      const nothingChanged = async (b: { u: string; tid: string }, cid: string, email: string) => {
        const m = await metaOf(b.u)
        expect(m.sedra_deleted_at).toBeUndefined()
        expect((await row(`select email from "user" where id = ?`, [b.u]))[0].email).toBe(email)
        expect(await row(`select 1 from foulad_tenant_member where actor_id = ? and deleted_at is null`, [b.u])).toHaveLength(1)
        expect((await customer(cid)).email).not.toMatch(/erased\./)
        expect(await row(`select 1 from foulad_audit_log where capability = 'me.account.delete' and actor_id = ?`, [b.u])).toHaveLength(0)
        expect(await erased(cid)).toHaveLength(0)
      }

      describe("F1: shopper erasure runs exactly once under parallel requests", () => {
        for (const n of [3, 8]) {
          it(`${n} parallel requests with delete_shopper_account true, 25 rounds: one erase, one audit row, one pseudonym, every answer the same outcome`, async () => {
            for (let round = 0; round < 25; round++) {
              const { p } = await person(`par${n}`)
              await setMeta(p.u, strongMeta(p.customerId))
              const actor = await appActor(cx(), `Bearer ${p.session.access}`, { allowDeleted: true })
              const out = await Promise.all(Array.from({ length: n }, () => delFn(p.session.access, { deleteShopperAccount: true }, actor)))
              const ok = out.filter((r) => r.status === 200)
              expect(ok.length).toBeGreaterThanOrEqual(1)
              for (const r of out) if (r.status !== 200) expect([r.status, r.details?.retryable]).toEqual([409, true])
              expect(new Set(ok.map((r) => r.data.shopper_account))).toEqual(new Set(["deleted"]))
              expect(await erased(p.customerId)).toHaveLength(1)
              const cu = await customer(p.customerId)
              expect(cu.email).toMatch(/^erased\.[0-9a-f]{16}@customers\.sedra\.invalid$/)
              expect((await metaOf(p.u)).sedra_deleted_shopper_outcome).toBe("deleted")
            }
          })
        }
        it("true and false in parallel: the first call's choice wins and every 200 reports the same outcome (documented)", async () => {
          for (let round = 0; round < 10; round++) {
            const { p } = await person("mix")
            await setMeta(p.u, strongMeta(p.customerId))
            const actor = await appActor(cx(), `Bearer ${p.session.access}`, { allowDeleted: true })
            const out = await Promise.all([true, false, true, false, false].map((v) => delFn(p.session.access, { deleteShopperAccount: v }, actor)))
            const outcomes = new Set(out.filter((r) => r.status === 200).map((r) => r.data.shopper_account))
            expect(outcomes.size).toBe(1)
            const deleted = (await erased(p.customerId)).length
            expect([...outcomes][0]).toBe(deleted === 1 ? "deleted" : "unlinked_kept")
            expect(deleted).toBeLessThanOrEqual(1)
          }
        })
        it("the erasure succeeded but its outcome was not recorded (a crash between the two): the retry does not erase a second time", async () => {
          const { p } = await person("crash")
          await setMeta(p.u, strongMeta(p.customerId))
          // Fails AFTER the shopper's own record was erased (the relationship update comes next inside eraseCustomer), then again between nothing: the retry converges.
          const spy = jest.spyOn(tenants(), "listCustomerRelationships").mockRejectedValueOnce(new Error("injected failure"))
          let first: any
          try { first = await delFn(p.session.access, { deleteShopperAccount: true }) } finally { spy.mockRestore() }
          expect([first.status, first.reason]).toEqual([409, "shopper_account_delete_failed"])
          const emailAfterFirst = (await customer(p.customerId)).email
          expect(emailAfterFirst).toMatch(/^erased\./)
          const second = await delFn(p.session.access, { deleteShopperAccount: true })
          expect([second.status, second.data?.shopper_account]).toEqual([200, "deleted"])
          expect((await customer(p.customerId)).email).toBe(emailAfterFirst)
          expect(await erased(p.customerId)).toHaveLength(1)
        })
        it("eraseCustomer itself is safe to repeat: the same pseudonym, one audit row", async () => {
          const { eraseCustomer } = require("../../src/lib/foulad/customers")
          const cu = (await cx().resolve(Modules.CUSTOMER).createCustomers([{ email: `rep-${run}@example.test`, has_account: true }]))[0]
          await eraseCustomer(cx(), cu.id, "DELETE")
          const e1 = (await customer(cu.id)).email
          await eraseCustomer(cx(), cu.id, "DELETE"); await eraseCustomer(cx(), cu.id, "DELETE")
          expect([(await customer(cu.id)).email, (await erased(cu.id)).length]).toEqual([e1, 1])
        })
      })

      describe("F2: erasing the shopper account from a merchant request needs the shopper's own strong, recent sign-in", () => {
        const refusedWithNothingChanged = async (b: any, cid: string, email: string) => {
          const r = await delFn(b.access, { deleteShopperAccount: true })
          expect([r.status, r.reason, r.details.retryable, r.details.nothing_changed]).toEqual([409, "shopper_account_step_up_required", false, true])
          expect(r.details.how_to_proceed.join(" ")).toMatch(/POST \/sedra\/customer\/account\/delete/)
          await nothingChanged(b, cid, email)
        }
        it("a strong, fresh link is recorded server-side and the shopper account may be deleted", async () => {
          const b = await bare("f2a")
          const sh = await shopper(`f2a-${run}@example.test`)
          await linkCustomerAccount(cx(), b.u, sh.token())
          const m = await metaOf(b.u)
          expect([m.sedra_customer_link_strength, typeof m.sedra_customer_link_at]).toEqual(["strong", "string"])
          const pv = await api.get("/sedra/app/me/delete-preview", H(b.access))
          expect([pv.status, pv.data.linked_shopper_account, pv.data.shopper_delete_available]).toEqual([200, true, true])
          const r = await delFn(b.access, { deleteShopperAccount: true })
          expect([r.status, r.data.shopper_account]).toEqual([200, "deleted"])
          expect((await customer(sh.id)).email).toMatch(/^erased\./)
        })
        it("a link made with an OLD shopper sign-in (not recent) is weak: refused before any change, and the default keep-and-unlink still works", async () => {
          const b = await bare("f2b")
          const sh = await shopper(`f2b-${run}@example.test`)
          const email = (await row(`select email from "user" where id = ?`, [b.u]))[0].email
          await linkCustomerAccount(cx(), b.u, sh.token(1200))
          expect((await metaOf(b.u)).sedra_customer_link_strength).toBe("weak")
          expect((await api.get("/sedra/app/me/delete-preview", H(b.access))).data.shopper_delete_available).toBe(false)
          await refusedWithNothingChanged(b, sh.id, email)
          const keep = await delFn(b.access, {})
          expect([keep.status, keep.data.shopper_account]).toEqual([200, "unlinked_kept"])
          expect((await customer(sh.id)).email).toBe(`f2b-${run}@example.test`)
        })
        it("a phone-only session (a recycled number) cannot link a shopper account strongly: the same gate as the shopper's own route", async () => {
          const b = await bare("f2c")
          const cu = (await cx().resolve(Modules.CUSTOMER).createCustomers([{ email: `f2c-${run}@example.test`, has_account: true }]))[0]
          const ai = await cx().resolve(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "sedra_phone", entity_id: "+97336007001", user_metadata: { phone_e164: "+97336007001", phone_verified_at: new Date().toISOString() } }], app_metadata: { customer_id: cu.id } } as any)
          const token = mintCustomerToken(cx(), cu.id, (Array.isArray(ai) ? ai[0] : ai).id, "sedra_phone").token
          const email = (await row(`select email from "user" where id = ?`, [b.u]))[0].email
          await withFlag("0", () => linkCustomerAccount(cx(), b.u, token))
          expect((await metaOf(b.u)).sedra_customer_link_strength).toBe("weak")
          await refusedWithNothingChanged(b, cu.id, email)
        })
        it("a legacy link without the recorded strength is refused (absent means not strong)", async () => {
          const { p } = await person("f2d")
          const email = (await row(`select email from "user" where id = ?`, [p.u]))[0].email
          const pv = await api.get("/sedra/app/me/delete-preview", H(p.session.access))
          expect([pv.data.linked_shopper_account, pv.data.shopper_delete_available]).toEqual([true, false])
          const r = await delFn(p.session.access, { deleteShopperAccount: true })
          expect([r.status, r.reason]).toEqual([409, "shopper_account_step_up_required"])
          expect((await row(`select email from "user" where id = ?`, [p.u]))[0].email).toBe(email)
          expect(await erased(p.customerId)).toHaveLength(0)
        })
        it("a strong link that is older than the recent window is refused; re-linking with a strong sign-in makes it available again", async () => {
          const b = await bare("f2e")
          const sh = await shopper(`f2e-${run}@example.test`)
          const email = (await row(`select email from "user" where id = ?`, [b.u]))[0].email
          await linkCustomerAccount(cx(), b.u, sh.token())
          await setMeta(b.u, { sedra_customer_link_auth_at: new Date(Date.now() - 11 * 60_000).toISOString() })
          await refusedWithNothingChanged(b, sh.id, email)
          await linkCustomerAccount(cx(), b.u, sh.token())
          expect((await delFn(b.access, { deleteShopperAccount: true })).data.shopper_account).toBe("deleted")
        })
        it("the strength cannot be forged by a client: the link and profile bodies are strict and the keys are never read from a request", async () => {
          const b = await bare("f2f")
          const sh = await shopper(`f2f-${run}@example.test`)
          const email = (await row(`select email from "user" where id = ?`, [b.u]))[0].email
          const old = sh.token(1200)
          const forged = await api.post("/sedra/app/me/customer-account", { customer_token: old, sedra_customer_link_strength: "strong", strength: "strong" }, H(b.access))
          expect(forged.status).toBe(400)
          const prof = await api.patch("/sedra/app/me", { metadata: { sedra_customer_link_strength: "strong", sedra_customer_link_at: new Date().toISOString() } }, H(b.access))
          expect([400, 404, 405]).toContain(prof.status)
          const ok = await api.post("/sedra/app/me/customer-account", { customer_token: old }, H(b.access))
          expect(ok.status).toBe(200)
          expect((await metaOf(b.u)).sedra_customer_link_strength).toBe("weak")
          await refusedWithNothingChanged(b, sh.id, email)
        })
        it("no linked shopper account: the new check does not apply (outcome none)", async () => {
          const b = await bare("f2g")
          const r = await delFn(b.access, { deleteShopperAccount: true })
          expect([r.status, r.data.shopper_account]).toEqual([200, "none"])
        })
      })

      describe("F3 and F4: booking staff effects, vendor phone and email, helpdesk file names", () => {
        it("clears title and specialties, tells the owners (counts only) about future bookings and restricted services, once, and keeps other staff untouched", async () => {
          const { tid, co, p } = await person("f3")
          const bk = cx().resolve(BOOKING_MODULE) as any
          const staff = await bk.createBookingStaffs({ tenant_id: tid, user_id: p.u, display_name: "Layla Hairdresser", title: "Senior stylist", bio: "bio", specialties: ["color", "cut"], location_ids: [] })
          const other = await bk.createBookingStaffs({ tenant_id: tid, user_id: null, display_name: "Other", title: "Stylist", specialties: ["cut"], location_ids: [] })
          const svc = (staffIds: string[], name: string) => bk.createBookingServices({ tenant_id: tid, name, price: 5, currency_code: "bhd", duration_min: 30, location_ids: [], staff_ids: staffIds })
          await svc([staff.id], "Restricted A"); await svc([staff.id, other.id], "Restricted B"); await svc([other.id], "Other only"); await svc([], "Open")
          const mkBooking = (staffId: string, when: number, status: string) => bk.createBookings({ tenant_id: tid, reference: `BK${run}${++seq}`, location_id: "loc_x", service_id: "svc_x", staff_id: staffId, starts_at: new Date(when), ends_at: new Date(when + 1800_000), block_starts_at: new Date(when), block_ends_at: new Date(when + 1800_000), status, price: 5, currency_code: "bhd", deposit_amount: 0, paid_amount: 0, payment_mode: "free", payment_status: "not_required" })
          const day = 86400_000
          await mkBooking(staff.id, Date.now() + 2 * day, "confirmed"); await mkBooking(staff.id, Date.now() + 3 * day, "pending_confirmation")
          await mkBooking(staff.id, Date.now() - 2 * day, "completed"); await mkBooking(staff.id, Date.now() + 4 * day, "cancelled"); await mkBooking(other.id, Date.now() + 2 * day, "confirmed")
          const access = p.session.access
          expect((await delFn(access, {})).status).toBe(200)
          const [s] = await row(`select display_name, title, bio, specialties, bookable, status from foulad_booking_staff where id = ?`, [staff.id])
          expect(s).toEqual({ display_name: "Former team member", title: null, bio: null, specialties: null, bookable: false, status: "inactive" })
          const [o] = await row(`select display_name, title, specialties, bookable from foulad_booking_staff where id = ?`, [other.id])
          expect(o).toEqual({ display_name: "Other", title: "Stylist", specialties: ["cut"], bookable: true })
          const notes = await row(`select title, body from foulad_app_notification where user_id = ? and title = 'Reassign bookings'`, [co])
          expect(notes).toHaveLength(1)
          expect(notes[0].body).toMatch(/2 upcoming bookings are still assigned/)
          expect(notes[0].body).toMatch(/2 services are restricted/)
          expect(notes[0].body).not.toMatch(/Layla|stylist/i)
          const logs = await row(`select result_summary, input_redacted from foulad_audit_log where capability = 'account.deletion.staff_reassign' and tenant_id = ?`, [tid])
          expect(logs).toHaveLength(1)
          expect(logs[0].result_summary).toEqual({ future_bookings: 2, restricted_services: 2 })
          // a second finisher sends nothing more
          const { finishAccountDeletion } = require("../../src/lib/foulad/profile")
          await finishAccountDeletion(cx(), p.u, { type: "user", id: p.u, scopes: "*", platformAdmin: false, memberships: {} } as any)
          expect(await row(`select 1 from foulad_app_notification where user_id = ? and title = 'Reassign bookings'`, [co])).toHaveLength(1)
        })
        it("no notice when nothing points at the removed staff profile", async () => {
          const { tid, co, p } = await person("f3b")
          await (cx().resolve(BOOKING_MODULE) as any).createBookingStaffs({ tenant_id: tid, user_id: p.u, display_name: "Solo", location_ids: [] })
          expect((await delFn(p.session.access, {})).status).toBe(200)
          expect(await row(`select 1 from foulad_app_notification where user_id = ? and title = 'Reassign bookings'`, [co])).toHaveLength(0)
        })
        it("nulls the file name of helpdesk attachments the person uploaded (the stored file stays), not another person's", async () => {
          const { tid, co, p } = await person("f4h")
          const hd = cx().resolve(HELPDESK_MODULE) as any
          const mk = (by: string, filename: string) => hd.createHelpdeskAttachments({ tenant_id: tid, uploader_party: "business", uploaded_by: by, filename, content_type: "application/pdf", size: 3, sha256: "b".repeat(64), data_base64: "YWJj" })
          const mine = await mk(p.u, "Layla Passport.pdf"), theirs = await mk(co, "Owner Contract.pdf")
          expect((await delFn(p.session.access, {})).status).toBe(200)
          const rows = await row(`select id, filename, data_base64, sha256 from foulad_helpdesk_attachment where id = any(?) order by filename`, [[mine.id, theirs.id]])
          expect(rows.map((r: any) => [r.filename, r.data_base64, r.sha256])).toEqual([["Owner Contract.pdf", "YWJj", "b".repeat(64)], ["file", "YWJj", "b".repeat(64)]])
        })
      })

      // ---------------------------------------------------------------- B1: vendor contact clearing is scoped to the person's own seller shops
      describe("B1: a vendor's phone or email is cleared only on a shop the person was seated on, and only for a value Sedra verified as theirs", () => {
        const verifyPhone = (u: string, phone: string) => (cx().resolve(ONBOARDING_MODULE) as any).createPhoneVerifications({ user_id: u, phone_e164: phone, provider: "firebase", status: "active", verified_at: new Date() })
        const newVendor = async (tid: string, name: string, extra: Record<string, any>) => (await (cx().resolve(MARKETPLACE_MODULE) as any).createVendors([{ tenant_id: tid, handle: `bv${run}${++seq}`, name, commission_rate: 10, ...extra }]))[0]
        const seatOn = async (tid: string, vendorId: string, u: string) => {
          await tenants().createTenantMembers([{ tenant_id: tid, actor_type: "user", actor_id: u, role: "owner", vendor_id: vendorId }, { tenant_id: tid, actor_type: "user", actor_id: await mkUser(), role: "owner", vendor_id: vendorId }])
        }
        const vrow = async (id: string) => (await row(`select phone, contact_email from foulad_vendor where id = ?`, [id]))[0]
        const otherTenant = async () => (await tenants().createTenants({ handle: `bt${run}${++seq}`, name: "Victim business" })).id as string

        it("clears the person's own verified number and email on a shop they were seated on; the same values on a sibling shop without their seat and on another business stay", async () => {
          const { tid, p } = await person("b1a")
          const vt = await otherTenant(), shop = await otherTenant()
          await verifyPhone(p.u, "+97336007777")
          const mine = await newVendor(shop, "Mine", { phone: "+973-3600-7777", contact_email: `  ${p.email.toUpperCase()}  ` })
          const sibling = await newVendor(shop, "Sibling", { phone: "+97336007777", contact_email: p.email })
          const victim = await newVendor(vt, "Victim", { phone: "+97336007777", contact_email: p.email })
          await seatOn(shop, mine.id, p.u)
          expect((await delFn(p.session.access, {})).status).toBe(200)
          expect(await vrow(mine.id)).toEqual({ phone: null, contact_email: null })
          expect(await vrow(sibling.id)).toEqual({ phone: "+97336007777", contact_email: p.email })
          expect(await vrow(victim.id)).toEqual({ phone: "+97336007777", contact_email: p.email })
          expect((await metaOf(p.u)).sedra_deleted_vendors).toBeUndefined()
        })
        it("a hostile profile phone and an unverified identity email that equal a victim's values change nothing outside, nor on the attacker's own shop", async () => {
          const { tid, p } = await person("b1b")
          const vt = await otherTenant()
          const shop = await otherTenant()
          const victim = await newVendor(vt, "Victim", { phone: "+97317001234", contact_email: `victim${run}@example.test` })
          const own = await newVendor(shop, "Own", { phone: "+97317001234", contact_email: `victim${run}@example.test` })
          await seatOn(shop, own.id, p.u)
          // the unverified, self-asserted values: the profile phone (free text) and an identity whose email is not verified
          await row(`update "user" set metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object('sedra_profile', jsonb_build_object('phone', ?::text)) where id = ?`, ["+973 1700 1234", p.u])
          await (cx().resolve(APP_ACCESS_MODULE) as any).createAppIdentities({ provider: "email", subject: `hostile-${run}`, email: `victim${run}@example.test`, email_verified: false, user_id: p.u })
          expect((await delFn(p.session.access, {})).status).toBe(200)
          expect(await vrow(victim.id)).toEqual({ phone: "+97317001234", contact_email: `victim${run}@example.test` })
          expect(await vrow(own.id)).toEqual({ phone: "+97317001234", contact_email: `victim${run}@example.test` })
        })
        it("a person with a business seat but no seat on a shop clears nothing, even where a shop of their own business carries their verified number and email", async () => {
          const { tid, p } = await person("b1c")
          await verifyPhone(p.u, "+97336008888")
          const v = await newVendor(tid, "Unseated", { phone: "+97336008888", contact_email: p.email })
          expect((await delFn(p.session.access, {})).status).toBe(200)
          expect(await vrow(v.id)).toEqual({ phone: "+97336008888", contact_email: p.email })
        })
        it("the scope is kept with the marker, so a retry and the job path (no actor) still clear the person's own shop after the seats are gone", async () => {
          const { tid, p } = await person("b1d")
          await verifyPhone(p.u, "+97336009999")
          const shop = await otherTenant()
          const mine = await newVendor(shop, "Mine", { phone: "+97336009999", contact_email: p.email })
          await seatOn(shop, mine.id, p.u)
          const cl = await tenants().createApiClients({ name: `ai ${run}${++seq}`, kind: "ai_assistant", key_prefix: crypto.randomBytes(8).toString("hex"), key_hash: "h", scopes: { scopes: [], connected: { authorized_by: p.u, method: "oauth_login", access: "assistant" } }, created_by: p.u })
          await tenants().createTenantMembers({ tenant_id: tid, actor_type: "api_client", actor_id: cl.id, role: "operator" })
          const spy = jest.spyOn(tenants(), "updateApiClients").mockRejectedValueOnce(new Error("injected failure"))
          let first: any
          try { first = await delFn(p.session.access, {}) } finally { spy.mockRestore() }
          expect([first.status, first.reason]).toEqual([409, "ai_connection_revoke_failed"])
          expect(await row(`select 1 from foulad_tenant_member where actor_id = ? and deleted_at is null`, [p.u])).toHaveLength(0)
          expect((await metaOf(p.u)).sedra_deleted_vendors).toEqual([mine.id])
          await finishAccountDeletion(cx(), p.u)
          expect(await vrow(mine.id)).toEqual({ phone: null, contact_email: null })
        })
      })

      // ---------------------------------------------------------------- B2: no connection held across the shopper step, at a pool of 5
      describe("B2: the shopper step takes a conditional row claim (no connection held): bursts at a pool of 5 stay fast and the pool stays usable", () => {
        const atPool5 = async <T>(fn: () => Promise<T>) => {
          const pool = pg().client.pool
          const prev = { max: pool.max, acquire: pool.acquireTimeoutMillis }
          pool.max = 5; pool.acquireTimeoutMillis = 8000
          try { return await fn() } finally { pool.max = prev.max; pool.acquireTimeoutMillis = prev.acquire }
        }
        const burst = async (persons: number, perPerson: number) => {
          const ps = [] as any[]
          for (let i = 0; i < persons; i++) {
            const { p } = await person(`b2n${persons}`)
            await setMeta(p.u, strongMeta(p.customerId))
            ps.push({ p, actor: await appActor(cx(), `Bearer ${p.session.access}`, { allowDeleted: true }) })
          }
          return atPool5(async () => {
            let probe = 0
            let stop = false
            const probing = (async () => { while (!stop) { const t0 = Date.now(); await pg().raw("select 1"); probe = Math.max(probe, Date.now() - t0); await new Promise((r) => setTimeout(r, 50)) } })()
            const timed = async (x: any) => { const t0 = Date.now(); const r = await delFn(x.p.session.access, { deleteShopperAccount: true }, x.actor); return { ...r, ms: Date.now() - t0 } }
            const out = await Promise.all(ps.flatMap((x) => Array.from({ length: perPerson }, () => timed(x))))
            stop = true; await probing
            return { ps, out, probe }
          })
        }
        for (const [persons, per] of [[5, 1], [8, 1], [12, 1], [4, 3]] as const) {
          it(`${persons} persons x ${per} parallel true requests at a pool of 5: every answer within 5 s, the pool is never starved, one erase and one audit row per person`, async () => {
            const { ps, out, probe } = await burst(persons, per)
            for (const r of out) { expect(r.ms).toBeLessThan(5000); if (r.status !== 200) expect([r.status, r.details?.retryable]).toEqual([409, true]) }
            expect(probe).toBeLessThan(2500)
            // losers (retryable 409) retry once: everyone ends deleted, exactly one erase each
            for (const x of ps) {
              const again = await delFn(x.p.session.access, { deleteShopperAccount: true }, x.actor)
              expect([again.status, again.data?.shopper_account]).toEqual([200, "deleted"])
              expect(await erased(x.p.customerId)).toHaveLength(1)
              expect((await customer(x.p.customerId)).email).toMatch(/^erased\.[0-9a-f]{16}@customers\.sedra\.invalid$/)
            }
          })
        }
        it("a held claim answers a retryable 409 account_change_in_progress at once, and an expired claim is taken over", async () => {
          const { p } = await person("b2c")
          await setMeta(p.u, strongMeta(p.customerId))
          const actor = await appActor(cx(), `Bearer ${p.session.access}`, { allowDeleted: true })
          // a held (fresh) claim: marker is written by the first call; the claim is placed before the step by a competing finisher
          await row(`update "user" set metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object('sedra_shopper_claim', jsonb_build_object('id', 'other', 'at', now()::text)) where id = ?`, [p.u])
          const t0 = Date.now()
          const r1 = await delFn(p.session.access, { deleteShopperAccount: true }, actor)
          expect([r1.status, r1.reason, r1.details.retryable]).toEqual([409, "account_change_in_progress", true])
          expect(Date.now() - t0).toBeLessThan(5000)
          expect(await erased(p.customerId)).toHaveLength(0)
          await row(`update "user" set metadata = jsonb_set(metadata, '{sedra_shopper_claim,at}', to_jsonb((now() - interval '3 minutes')::text)) where id = ?`, [p.u])
          const r2 = await delFn(p.session.access, { deleteShopperAccount: true }, actor)
          expect([r2.status, r2.data?.shopper_account]).toEqual([200, "deleted"])
          expect((await metaOf(p.u)).sedra_shopper_claim).toBeUndefined()
        })
        it("matrix at a pool of 5: deletions with the shopper choice, a real set_role, a real acceptInvitation and a link run together without a stall", async () => {
          for (let round = 0; round < 6; round++) {
            const t: any = await provisionTenant(cx(), { handle: `mx${run}${round}${++seq}`, name: "Matrix", currency_code: "bhd" } as any)
            const mid = t.tenant.id as string
            const A = await person(`mxa${round}`), C = await person(`mxc${round}`)
            await setMeta(A.p.u, strongMeta(A.p.customerId)); await setMeta(C.p.u, strongMeta(C.p.customerId))
            const live = await mkUser(), mgr = await mkUser(), inviteeOwner = await mkUser(), q = await mkUser()
            await tenants().createTenantMembers([{ tenant_id: mid, actor_type: "user", actor_id: live, role: "owner" }, { tenant_id: mid, actor_type: "user", actor_id: A.p.u, role: "owner" }, { tenant_id: mid, actor_type: "user", actor_id: inviteeOwner, role: "owner" }, { tenant_id: mid, actor_type: "user", actor_id: mgr, role: "manager" }])
            const seats = await tenants().listTenantMembers({ tenant_id: mid }, { take: 20 })
            const mgrSeat = seats.find((m: any) => m.actor_id === mgr)
            const inv = await (cx().resolve(APP_ACCESS_MODULE) as any).createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), tenant_id: mid, role: "manager", vendor_id: null, status: "pending", invited_by: live, expires_at: new Date(Date.now() + 86400_000) })
            const sh = await shopper(`mx${round}-${run}@example.test`)
            const actorA = await appActor(cx(), `Bearer ${A.p.session.access}`, { allowDeleted: true })
            const actorC = await appActor(cx(), `Bearer ${C.p.session.access}`, { allowDeleted: true })
            const asLive = { type: "user" as const, id: live, scopes: "*" as const, platformAdmin: false, memberships: { [mid]: "owner" as const } }
            const settle = (pr: Promise<any>) => pr.then((v) => ({ ok: true, v }), (e) => ({ ok: false, status: e.status, reason: e.details?.reason ?? e.message }))
            await atPool5(async () => {
              const t0 = Date.now()
              const res = await Promise.all([
                settle(delFn(A.p.session.access, { deleteShopperAccount: true }, actorA)), settle(delFn(C.p.session.access, { deleteShopperAccount: true }, actorC)),
                settle(invoke(cx(), asLive as any, { capability: "team.members.set_role", tenant: mid, input: { member_id: mgrSeat.id, role: "operator" }, idempotency_key: `mx-${run}-${++seq}` }, { channel: "test" })),
                settle(acceptInvitation(cx(), inv, inviteeOwner)), settle(linkCustomerAccount(cx(), q, sh.token())), settle(pg().raw("select 1")),
              ])
              expect(Date.now() - t0).toBeLessThan(25_000)
              for (const r of res) if (!r.ok) expect([409, 401, 403]).toContain((r as any).status)
            })
            expect(await erased(C.p.customerId)).toHaveLength(1)
          }
        })
      })

      // ---------------------------------------------------------------- B3: the step-up cannot be bypassed
      describe("B3: the shopper step-up is decided with the marker, needs a current token, and is measured from the shopper's sign-in", () => {
        it("a weak link made after the early check and before the marker is not honoured: refused, nothing changed", async () => {
          const b = await bare("b3a")
          const sh = await shopper(`b3a-${run}@example.test`)
          const email = (await row(`select email from "user" where id = ?`, [b.u]))[0].email
          await linkCustomerAccount(cx(), b.u, sh.token())
          const actor = await appActor(cx(), `Bearer ${b.access}`, { allowDeleted: true })
          // the early check has passed (strong); the person's recent-auth lookup is the next step: a weak re-link lands exactly there
          const access = cx().resolve(APP_ACCESS_MODULE)
          const real = access.listAppSessions.bind(access)
          const spy = jest.spyOn(access, "listAppSessions").mockImplementationOnce(async (...a: any[]) => { await linkCustomerAccount(cx(), b.u, sh.token(1200)); return real(...a) })
          let r: any
          try { r = await delFn(b.access, { deleteShopperAccount: true }, actor) } finally { spy.mockRestore() }
          expect([r.status, r.reason]).toEqual([409, "shopper_account_step_up_required"])
          await nothingChanged(b, sh.id, email)
        })
        it("the customer being erased is the one the strong link was recorded for", async () => {
          const { p } = await person("b3a2")
          const other = await shopper(`b3a2o-${run}@example.test`)
          // a strong record bound to ANOTHER customer does not authorise erasing the linked one
          await setMeta(p.u, strongMeta(other.id))
          const r = await delFn(p.session.access, { deleteShopperAccount: true })
          expect([r.status, r.reason]).toEqual([409, "shopper_account_step_up_required"])
          expect(await erased(p.customerId)).toHaveLength(0)
        })
        it("a token whose shopper signed out cannot link (session_revoked), and a sign-out after a strong link withdraws it", async () => {
          const b = await bare("b3b")
          const sh = await shopper(`b3b-${run}@example.test`)
          const token = sh.token()
          await revokeCustomerSessions(cx(), sh.id, Math.floor(Date.now() / 1000) + 5)
          await expect(linkCustomerAccount(cx(), b.u, token)).rejects.toMatchObject({ details: { reason: "session_revoked" } })
          expect((await metaOf(b.u)).sedra_customer_id).toBeUndefined()
          // a fresh sign-in after the sign-out links strong; signing out again afterwards withdraws the proof
          await new Promise((r) => setTimeout(r, 0))
          const sh2 = await shopper(`b3b2-${run}@example.test`)
          const b2 = await bare("b3b2")
          await linkCustomerAccount(cx(), b2.u, sh2.token())
          expect((await api.get("/sedra/app/me/delete-preview", H(b2.access))).data.shopper_delete_available).toBe(true)
          await revokeCustomerSessions(cx(), sh2.id, Math.floor(Date.now() / 1000) + 5)
          expect((await api.get("/sedra/app/me/delete-preview", H(b2.access))).data.shopper_delete_available).toBe(false)
          const r = await delFn(b2.access, { deleteShopperAccount: true })
          expect([r.status, r.reason]).toEqual([409, "shopper_account_step_up_required"])
        })
        it("the window runs from the shopper's sign-in, not from the link: a fresh link time over an old sign-in is refused, 9 minutes is accepted", async () => {
          const { p } = await person("b3c")
          await setMeta(p.u, strongMeta(p.customerId, 10 * 60_000 + 10_000))
          const refused = await delFn(p.session.access, { deleteShopperAccount: true })
          expect([refused.status, refused.reason]).toEqual([409, "shopper_account_step_up_required"])
          await setMeta(p.u, strongMeta(p.customerId, 9 * 60_000))
          expect((await delFn(p.session.access, { deleteShopperAccount: true })).data.shopper_account).toBe("deleted")
        })
      })

      // ---------------------------------------------------------------- (d) eraseCustomer is atomic for every caller
      describe("eraseCustomer: parallel direct calls produce one pseudonym and one audit row", () => {
        for (const n of [2, 5]) {
          it(`${n} parallel direct calls, 25 rounds`, async () => {
            for (let round = 0; round < 25; round++) {
              const cu = (await cx().resolve(Modules.CUSTOMER).createCustomers([{ email: `par${n}-${run}-${round}@example.test`, has_account: true }]))[0]
              await Promise.all(Array.from({ length: n }, () => eraseCustomer(cx(), cu.id, "DELETE")))
              expect(await erased(cu.id)).toHaveLength(1)
              const e1 = (await customer(cu.id)).email
              expect(e1).toMatch(/^erased\.[0-9a-f]{16}@customers\.sedra\.invalid$/)
              await eraseCustomer(cx(), cu.id, "DELETE")
              expect([(await customer(cu.id)).email, (await erased(cu.id)).length]).toEqual([e1, 1])
            }
          })
        }
        it("a repeat after the first caller crashed before the audit row writes the row once", async () => {
          const cu = (await cx().resolve(Modules.CUSTOMER).createCustomers([{ email: `crash-${run}@example.test`, has_account: true }]))[0]
          const spy = jest.spyOn(tenants(), "listCustomerRelationships").mockRejectedValueOnce(new Error("injected failure"))
          try { await expect(eraseCustomer(cx(), cu.id, "DELETE")).rejects.toThrow() } finally { spy.mockRestore() }
          expect(await erased(cu.id)).toHaveLength(0)
          const e1 = (await customer(cu.id)).email
          await eraseCustomer(cx(), cu.id, "DELETE")
          expect([(await customer(cu.id)).email, (await erased(cu.id)).length]).toEqual([e1, 1])
        })
      })

      // ---------------------------------------------------------------- (e) the link cannot overwrite the deletion marker
      describe("linking: a marked account is refused and the link never drops the deletion marker", () => {
        it("a marked account cannot link a shopper account (401 account_deleted), nothing is written", async () => {
          const b = await bare("e1")
          const sh = await shopper(`e1-${run}@example.test`)
          await setMeta(b.u, { sedra_deleted_at: new Date().toISOString() })
          await expect(linkCustomerAccount(cx(), b.u, sh.token())).rejects.toMatchObject({ details: { reason: "account_deleted" } })
          const m = await metaOf(b.u)
          expect([m.sedra_customer_id, m.sedra_customer_link_strength]).toEqual([undefined, undefined])
          expect((await customer(sh.id)).metadata?.sedra_merchant_user_id ?? null).toBeNull()
        })
        it("link racing a deletion, 10 rounds: the marker is always there afterwards and no link survives the scrub", async () => {
          for (let round = 0; round < 10; round++) {
            const b = await bare(`e2${round}`)
            const sh = await shopper(`e2-${run}-${round}@example.test`)
            const actor = await appActor(cx(), `Bearer ${b.access}`, { allowDeleted: true })
            const [d, l] = await Promise.allSettled([delFn(b.access, {}, actor), linkCustomerAccount(cx(), b.u, sh.token())])
            expect(d.status).toBe("fulfilled")
            const m = await metaOf(b.u)
            expect(typeof m.sedra_deleted_at).toBe("string")
            expect(m.sedra_customer_id).toBeUndefined()
            if (l.status === "rejected") expect((l.reason as any).details?.reason).toBe("account_deleted")
            else expect((await customer(sh.id)).metadata?.sedra_merchant_user_id ?? null).toBeNull()
          }
        })
      })

      // ---------------------------------------------------------------- N1: the erased marker means complete
      describe("eraseCustomer: the erased marker is written only when the personal data is gone, so a failed step is retried", () => {
        const rich = async (tag: string) => {
          const sh = await shopper(`n1${tag}-${run}@example.test`)
          const cu = cx().resolve(Modules.CUSTOMER)
          await cu.updateCustomers(sh.id, { first_name: "Mona", last_name: "Hassan", phone: "+97336001122" } as any)
          await cu.createCustomerAddresses({ customer_id: sh.id, address_1: "Road 1", city: "Manama", country_code: "bh" } as any)
          return sh
        }
        const state = async (id: string) => {
          const [c1] = await cx().resolve(Modules.CUSTOMER).listCustomers({ id }, { take: 1 })
          const addr = await cx().resolve(Modules.CUSTOMER).listCustomerAddresses({ customer_id: id }, { take: 10 })
          const idents = await row(`select id from auth_identity where deleted_at is null and app_metadata->>'customer_id' = ?`, [id])
          return { first: c1.first_name, phone: c1.phone, addresses: addr.length, identities: idents.length, claimed: c1.metadata?.sedra_erase_claimed_at ?? null, erased: c1.metadata?.sedra_erased_at ?? null }
        }
        const platform = { type: "user", id: "usr_n1", scopes: "*", platformAdmin: true, memberships: {} } as any
        it("a failed sign-in removal leaves the account unfinished (claimed, not erased); the merchant view does not say erased; the inactivity closure completes it", async () => {
          const sh = await rich("a")
          const spy = jest.spyOn(cx().resolve(Modules.AUTH), "deleteAuthIdentities").mockRejectedValueOnce(new Error("injected failure"))
          try { await expect(eraseCustomer(cx(), sh.id, "DELETE")).rejects.toThrow() } finally { spy.mockRestore() }
          const mid = await state(sh.id)
          expect([mid.first, mid.phone, mid.addresses, mid.identities, mid.erased]).toEqual(["Mona", "+97336001122", 1, 1, null])
          expect(mid.claimed).not.toBeNull()
          expect((await platformCustomer(cx(), platform, sh.id)).customer.account_status).toBe("active")
          // due for closure: noticed long ago, inactive for years
          const old = new Date(Date.now() - 800 * 86400_000).toISOString()
          await cx().resolve(Modules.CUSTOMER).updateCustomers(sh.id, { metadata: { [CLOSURE_NOTICE_KEY]: old, [LAST_SIGN_IN_KEY]: old } } as any)
          const r = await runCustomerLifecycle(cx(), { env: { SEDRA_CUSTOMER_AUTH_V2: "1" }, notify: async () => undefined })
          expect(r.closed).toBeGreaterThanOrEqual(1)
          const end = await state(sh.id)
          expect([end.first, end.phone, end.addresses, end.identities, end.claimed]).toEqual([null, null, 0, 0, null])
          expect(end.erased).not.toBeNull()
          expect((await platformCustomer(cx(), platform, sh.id)).customer.account_status).toBe("erased")
        })
        it("a failure after the sign-in methods are gone (a later step) is still finished by the closure, which does not exempt a started erasure", async () => {
          const sh = await rich("b")
          const spy = jest.spyOn(cx().resolve(Modules.CUSTOMER), "updateCustomers").mockRejectedValueOnce(new Error("injected failure"))
          try { await expect(eraseCustomer(cx(), sh.id, "DELETE")).rejects.toThrow() } finally { spy.mockRestore() }
          const mid = await state(sh.id)
          expect([mid.identities, mid.first, mid.erased]).toEqual([0, "Mona", null])
          const old = new Date(Date.now() - 800 * 86400_000).toISOString()
          await cx().resolve(Modules.CUSTOMER).updateCustomers(sh.id, { metadata: { [CLOSURE_NOTICE_KEY]: old, [LAST_SIGN_IN_KEY]: old } } as any)
          await runCustomerLifecycle(cx(), { env: { SEDRA_CUSTOMER_AUTH_V2: "1" }, notify: async () => undefined })
          const end = await state(sh.id)
          expect([end.first, end.phone, end.addresses, end.identities, end.claimed]).toEqual([null, null, 0, 0, null])
          expect(end.erased).not.toBeNull()
        })
        it("a repeat after a failed step completes it with the same pseudonym and one audit row", async () => {
          const sh = await rich("c")
          const spy = jest.spyOn(cx().resolve(Modules.AUTH), "deleteAuthIdentities").mockRejectedValueOnce(new Error("injected failure"))
          try { await expect(eraseCustomer(cx(), sh.id, "DELETE")).rejects.toThrow() } finally { spy.mockRestore() }
          const pseudonym = (await customer(sh.id)).email
          await eraseCustomer(cx(), sh.id, "DELETE")
          expect((await customer(sh.id)).email).toBe(pseudonym)
          expect((await state(sh.id)).erased).not.toBeNull()
          expect(await erased(sh.id)).toHaveLength(1)
        })
      })

      // ---------------------------------------------------------------- N2: invitations are cleared only for addresses Sedra proved
      describe("invitations: only the person's verified addresses", () => {
        it("an invitation to an UNVERIFIED identity email in another business stays valid; one to the account email is revoked", async () => {
          const { tid, p } = await person("n2")
          const vt = await tenants().createTenants({ handle: `n2${run}${++seq}`, name: "Other business" })
          const access = cx().resolve(APP_ACCESS_MODULE) as any
          const hostile = `victim-n2-${run}@example.test`
          await access.createAppIdentities({ provider: "email", subject: `n2-${run}`, email: hostile, email_verified: false, user_id: p.u })
          const mk = (email: string, tenant_id: string) => access.createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), tenant_id, email, role: "manager", status: "pending", invited_by: p.u, expires_at: new Date(Date.now() + 86400_000) })
          const victim = await mk(hostile, vt.id), mine = await mk(p.email, tid)
          expect((await delFn(p.session.access, {})).status).toBe(200)
          const [v] = await row(`select status, email from foulad_invitation where id = ?`, [victim.id])
          const [m] = await row(`select status, email from foulad_invitation where id = ?`, [mine.id])
          expect([v.status, v.email]).toEqual(["pending", hostile])
          expect([m.status, m.email]).toEqual(["revoked", null])
        })
      })

      // ---------------------------------------------------------------- N4: the gate itself checks the token is current
      describe("the shopper gate", () => {
        it("meetsShopperDeleteGate is false for a revoked token and true for a current one (called directly)", async () => {
          const sh = await shopper(`n4-${run}@example.test`)
          const token = sh.token()
          expect(await meetsShopperDeleteGate(cx(), sh.id, `Bearer ${token}`)).toBe(true)
          await revokeCustomerSessions(cx(), sh.id, Math.floor(Date.now() / 1000) + 5)
          expect(await meetsShopperDeleteGate(cx(), sh.id, `Bearer ${token}`)).toBe(false)
        })
      })
    })
  },
})
