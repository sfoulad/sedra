import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import crypto from "crypto"
import { appActor } from "../../src/lib/foulad/app-auth"
import { deleteMyAccount } from "../../src/lib/foulad/profile"
import { linkCustomerAccount } from "../../src/lib/foulad/onboarding/provisioning"
import { mintCustomerToken } from "../../src/lib/foulad/customer-auth"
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
      const metaOf = async (u: string) => (await row(`select metadata from "user" where id = ?`, [u]))[0].metadata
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
        it("clears a vendor contact phone that is the person's own (any formatting) and an email with stray spaces; another vendor's number and email stay", async () => {
          const { tid, p } = await person("f4")
          await row(`update "user" set metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object('sedra_profile', jsonb_build_object('phone', ?::text)) where id = ?`, ["+973 3600 7777", p.u])
          const mk = cx().resolve(MARKETPLACE_MODULE) as any
          const [mine, spaced, theirs] = await mk.createVendors([
            { tenant_id: tid, handle: `f4a${run}${++seq}`, name: "Mine", phone: "+97336007777", contact_email: `shop${run}@example.test`, commission_rate: 10 },
            { tenant_id: tid, handle: `f4b${run}${++seq}`, name: "Spaced", phone: "+973-3600-7777", contact_email: `  ${p.email.toUpperCase()}  `, commission_rate: 10 },
            { tenant_id: tid, handle: `f4c${run}${++seq}`, name: "Theirs", phone: "+97336009999", contact_email: `other${run}@example.test`, commission_rate: 10 },
          ])
          expect((await delFn(p.session.access, {})).status).toBe(200)
          const vs = await row(`select name, phone, contact_email from foulad_vendor where id = any(?) order by name`, [[mine.id, spaced.id, theirs.id]])
          expect(vs).toEqual([
            { name: "Mine", phone: null, contact_email: `shop${run}@example.test` },
            { name: "Spaced", phone: null, contact_email: null },
            { name: "Theirs", phone: "+97336009999", contact_email: `other${run}@example.test` },
          ])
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
    })
  },
})
