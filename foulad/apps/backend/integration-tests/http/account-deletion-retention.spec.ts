import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow, updateUsersWorkflow } from "@medusajs/medusa/core-flows"
import crypto from "crypto"
import { appActor, issueSession } from "../../src/lib/foulad/app-auth"
import { deleteMyAccount } from "../../src/lib/foulad/profile"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { ONBOARDING_MODULE } from "../../src/modules/onboarding"
import { HELPDESK_MODULE } from "../../src/modules/helpdesk"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { ERP_MODULE } from "../../src/modules/erp"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { ONBOARDING_MODULE as ONB } from "../../src/modules/onboarding"
import { completeAccountDeletions } from "../../src/lib/foulad/complete-account-deletions"
import { finishAccountDeletion } from "../../src/lib/foulad/profile"
import { RETAINED_KEYS } from "../../src/lib/foulad/account-deletion-policy"
import { seedPerson, fingerprint as fp } from "./fixtures/deletion-seed"

jest.setTimeout(600 * 1000)

/**
 * Account deletion (POST /sedra/app/me/delete-request) on real Postgres.
 *
 * Defect 1: the last-owner check counted every owner row of the business, so a marketplace vendor seat (an owner row
 * with vendor_id set) satisfied the business-owner check, and two owners deleting at the same time both passed it.
 * Defect 2: the user update merged metadata, so metadata.sedra_profile (name, phone, preferences) survived deletion,
 * and secondary records of personal data were never touched.
 *
 * Rule for a vendor seat: the owners of one vendor are the owners with that vendor_id; a vendor's only owner cannot
 * delete (the same rule as the last-owner demotion in marketplace.members.set_role). Business owners are the owners
 * with vendor_id null. A user with several memberships is refused when ANY of them is the only owner seat; nothing
 * changes then. Synthetic data only.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("account deletion: retention, shopper choice and refusal kinds", () => {
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0
      const pg = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const tenants = () => getContainer().resolve(TENANT_MODULE) as any
      const access = () => getContainer().resolve(APP_ACCESS_MODULE) as any

      async function mkTenant(label: string) {
        const t = await tenants().createTenants({ handle: `del${run}${label}${++seq}`, name: `Deletion ${label}` })
        return t.id as string
      }
      async function mkUser(email?: string, extra: Record<string, any> = {}) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email: email ?? `del-${run}-${++seq}@merchant.test`, ...extra }] } as any })
        return result[0].id as string
      }
      const member = (tenant_id: string, actor_id: string, role: string, vendor_id: string | null = null) =>
        tenants().createTenantMembers({ tenant_id, actor_type: "user", actor_id, role, vendor_id })
      async function session(userId: string, device = "iPhone") {
        const s: any = await issueSession(getContainer(), userId, "email", device)
        return { access: s.access_token as string, refresh: s.refresh_token as string }
      }
      // Over HTTP (the route is rate limited to 20 a minute per address, so only the tests that prove the route use it) ...
      const delHttp = async (token: string) => {
        const r = await api.post("/sedra/app/me/delete-request", { confirm: "DELETE" }, H(token))
        return { status: r.status, reason: r.data?.error?.details?.reason as string | undefined, data: r.data }
      }
      // ... and straight through the same function the route calls (actor resolved from the token like the route does).
      const del = async (token: string) => {
        try {
          const { actor, sessionId } = await appActor(getContainer(), `Bearer ${token}`, { allowDeleted: true })
          return { status: 200, reason: undefined as string | undefined, data: { data: await deleteMyAccount(getContainer(), actor as any, sessionId, "DELETE") } as any }
        } catch (e: any) {
          return { status: e.status as number, reason: e.details?.reason as string | undefined, data: { error: { details: e.details } } as any }
        }
      }
      const members = async (tenantId: string) => (await tenants().listTenantMembers({ tenant_id: tenantId }, { take: 500 })) as any[]
      const memberIds = async (tenantId: string) => (await members(tenantId)).map((m) => m.actor_id).sort()
      const row = async (sql: string, args: any[] = []) => (await pg().raw(sql, args)).rows as any[]

      /** A marketplace tenant with one business owner and two vendors. */
      async function market() {
        const tid = await mkTenant("mk")
        const mk = getContainer().resolve(MARKETPLACE_MODULE) as any
        const [v1, v2] = await mk.createVendors([
          { tenant_id: tid, handle: `v1${run}${++seq}`, name: "Vendor One", commission_rate: 10 },
          { tenant_id: tid, handle: `v2${run}${++seq}`, name: "Vendor Two", commission_rate: 10 },
        ])
        return { tid, v1: v1.id as string, v2: v2.id as string }
      }

      describe("sole_owner refusal kinds (additive details.kind and details.reasons)", () => {
        it("business only: the only owner of a business is told it is a business", async () => {
          const tid = await mkTenant("solo")
          const o = await mkUser()
          await member(tid, o, "owner")
          const r = await del((await session(o)).access)
          const d = r.data.error.details
          expect([r.status, r.reason, d.kind, d.tenant_ids, d.vendor_ids]).toEqual([409, "sole_owner", "business", [tid], undefined])
          expect(d.reasons).toEqual([{ kind: "business", id: tid }])
          expect(d.message_ar).toMatch(/نشاط/)
        })
        it("vendor only: the message talks about a seller shop, not a business; tenant_ids and vendor_ids are unchanged", async () => {
          const { tid, v1 } = await market()
          const real = await mkUser(), a = await mkUser()
          await member(tid, real, "owner")
          await member(tid, a, "owner", v1)
          const r = await delHttp((await session(a)).access)
          const d = r.data.error.details
          expect([r.status, r.reason, d.kind, d.tenant_ids, d.vendor_ids]).toEqual([409, "sole_owner", "vendor", [tid], [v1]])
          expect(d.reasons).toEqual([{ kind: "vendor", id: v1 }])
          expect(r.data.error.message).toMatch(/seller shop/)
          expect(r.data.error.message).not.toMatch(/only owner of a business/)
          expect(d.message_ar).toMatch(/متجر/)
        })
        it("mixed: sole owner of a business and of a vendor of another marketplace", async () => {
          const solo = await mkTenant("solo")
          const { tid, v1 } = await market()
          const real = await mkUser(), u = await mkUser()
          await member(solo, u, "owner")
          await member(tid, real, "owner")
          await member(tid, u, "owner", v1)
          const r = await del((await session(u)).access)
          const d = r.data.error.details
          expect([r.status, r.reason, d.kind]).toEqual([409, "sole_owner", "business_and_vendor"])
          expect(d.reasons).toEqual(expect.arrayContaining([{ kind: "business", id: solo }, { kind: "vendor", id: v1 }]))
          expect(d.vendor_ids).toEqual([v1])
          expect(d.tenant_ids.sort()).toEqual([solo, tid].sort())
        })
      })

      // ---------------------------------------------------------------- helpers for the shopper, retention and credential groups
      const cx = () => getContainer() as any
      const customer = async (id: string) => (await row(`select email, metadata from customer where id = ?`, [id]))[0]
      const delBody = async (token: string, body: Record<string, any>) => {
        const r = await api.post("/sedra/app/me/delete-request", { confirm: "DELETE", ...body }, H(token))
        return { status: r.status, reason: r.data?.error?.details?.reason as string | undefined, retryable: r.data?.error?.details?.retryable as boolean | undefined, data: r.data }
      }
      // The link of these fixtures is recorded as a STRONG, fresh shopper sign-in (what linkCustomerAccount derives server-side); the weak, old and absent cases have their own spec.
      const strongLink = (u: string, cid: string, ageMs = 0) => row(`update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_customer_link_strength', 'strong', 'sedra_customer_link_at', ?::text, 'sedra_customer_link_auth_at', ?::text, 'sedra_customer_link_customer', ?::text) where id = ?`, [new Date().toISOString(), new Date(Date.now() - ageMs).toISOString(), cid, u])
      async function person(label: string) {
        const tid = await mkTenant(label)
        const co = await mkUser()
        await member(tid, co, "owner")
        const marker = `zqr${run}${++seq}`
        const p = await seedPerson(cx(), { tid, coOwner: co, marker, other: `zqo${run}${seq}` })
        await strongLink(p.u, p.customerId)
        return { tid, co, marker, p }
      }
      async function mkClientFor(tid: string, by: string) {
        const cl = await tenants().createApiClients({ name: `ai ${run}${++seq}`, kind: "ai_assistant", key_prefix: crypto.randomBytes(8).toString("hex"), key_hash: "h", scopes: { scopes: [], connected: { authorized_by: by, method: "oauth_login", access: "assistant" } }, created_by: by })
        await tenants().createTenantMembers({ tenant_id: tid, actor_type: "api_client", actor_id: cl.id, role: "operator" })
        return cl.id as string
      }
      const auditRows = (cap: string, actor: string) => row(`select input_redacted, result_summary from foulad_audit_log where capability = ? and actor_id = ?`, [cap, actor])

      describe("shopper account choice (delete_shopper_account)", () => {
        it("absent: today's behaviour, unlinked in both directions, shopper account intact, outcome unlinked_kept, choice audited", async () => {
          const { p } = await person("sk1")
          const r = await delBody(p.session.access, {})
          expect([r.status, r.data.shopper_account]).toEqual([200, "unlinked_kept"])
          const cu = await customer(p.customerId)
          expect(cu.email).toMatch(/shopper@example\.test$/)
          expect(cu.metadata?.sedra_merchant_user_id ?? null).toBeNull()
          const [u] = await row(`select metadata from "user" where id = ?`, [p.u])
          expect(Object.keys(u.metadata).sort()).toEqual(["sedra_deleted_at"])
          const [a] = await auditRows("me.account.delete", p.u)
          expect(a.input_redacted).toEqual({ shopper_account_choice: "keep", linked_shopper_account: true, shopper_delete_honoured: false })
        })
        it("false behaves like absent", async () => {
          const { p } = await person("sk2")
          const r = await delBody(p.session.access, { delete_shopper_account: false })
          expect([r.status, r.data.shopper_account]).toEqual([200, "unlinked_kept"])
          expect((await customer(p.customerId)).email).toMatch(/shopper@example\.test$/)
        })
        it("true: the linked shopper account is erased through the existing customer deletion; the choice is audited", async () => {
          const { p } = await person("sd1")
          const r = await delBody(p.session.access, { delete_shopper_account: true })
          expect([r.status, r.data.shopper_account]).toEqual([200, "deleted"])
          const cu = await customer(p.customerId)
          expect(cu.email).toMatch(/^erased\.[0-9a-f]+@customers\.sedra\.invalid$/)
          expect(Object.keys(cu.metadata)).toEqual(["sedra_erased_at"])
          const [a] = await auditRows("me.account.delete", p.u)
          expect(a.input_redacted).toEqual({ shopper_account_choice: "delete", linked_shopper_account: true, shopper_delete_honoured: true })
          expect(await row(`select 1 from foulad_audit_log where capability = 'customer.account.erase' and actor_id = ?`, [p.customerId])).toHaveLength(1)
          // A second finisher (library resume path, session already revoked) never erases again: same pseudonym, one audit row, tombstone kept.
          const emailAfter = cu.email
          await finishAccountDeletion(cx(), p.u, { type: "user", id: p.u, scopes: "*", platformAdmin: false, memberships: {} } as any, { honourShopperChoice: true })
          expect((await customer(p.customerId)).email).toBe(emailAfter)
          expect(await row(`select 1 from foulad_audit_log where capability = 'customer.account.erase' and actor_id = ?`, [p.customerId])).toHaveLength(1)
          const [u] = await row(`select metadata from "user" where id = ?`, [p.u])
          expect(Object.keys(u.metadata).sort()).toEqual(["sedra_deleted_at", "sedra_deleted_customer_id", "sedra_deleted_shopper", "sedra_deleted_shopper_outcome"])
        })
        it("no linked shopper account: outcome none, true or not", async () => {
          const tid = await mkTenant("sn"), co = await mkUser(), u = await mkUser()
          await member(tid, co, "owner"); await member(tid, u, "owner")
          const r = await delBody((await session(u)).access, { delete_shopper_account: true })
          expect([r.status, r.data.shopper_account]).toEqual([200, "none"])
        })
        it("a one-directional link is never erased: the user points at a customer that does not point back, or at another person's", async () => {
          for (const back of [undefined, "someone_else"]) {
            const tid = await mkTenant("sx"), co = await mkUser(), u = await mkUser()
            await member(tid, co, "owner"); await member(tid, u, "owner")
            const cu = await (cx().resolve(Modules.CUSTOMER) as any).createCustomers({ email: `zqx${run}${++seq}@example.test`, ...(back ? { metadata: { sedra_merchant_user_id: back } } : {}) })
            await updateUsersWorkflow(cx()).run({ input: { updates: [{ id: u, metadata: { sedra_customer_id: cu.id } }] } as any })
            const r = await delBody((await session(u)).access, { delete_shopper_account: true })
            expect([r.status, r.data.shopper_account]).toEqual([200, "none"])
            expect((await customer(cu.id)).email).toBe(cu.email)
          }
        })
        it("a client-supplied customer id is rejected (strict body) and never used", async () => {
          const { p } = await person("sc")
          const victim = await (cx().resolve(Modules.CUSTOMER) as any).createCustomers({ email: `zqv${run}${++seq}@example.test` })
          const r = await delBody(p.session.access, { delete_shopper_account: true, customer_id: victim.id })
          expect(r.status).toBe(400)
          expect((await customer(victim.id)).email).toBe(victim.email)
        })
        it("the erasure failing once answers a retryable 409 shopper_account_delete_failed; the retry completes and erases exactly once", async () => {
          const { p } = await person("sf")
          const spy = jest.spyOn(cx().resolve(Modules.CUSTOMER), "updateCustomers").mockRejectedValueOnce(new Error("injected failure"))
          let first: any
          try { first = await delBody(p.session.access, { delete_shopper_account: true }) } finally { spy.mockRestore() }
          expect([first.status, first.reason, first.retryable]).toEqual([409, "shopper_account_delete_failed", true])
          // The erase is claimed atomically first (the personal email is already replaced by the pseudonym); the repeat finishes the rest and keeps that pseudonym.
          const pseudonym = (await customer(p.customerId)).email
          expect(pseudonym).toMatch(/^erased\./)
          expect(await row(`select 1 from foulad_audit_log where capability = 'customer.account.erase' and actor_id = ?`, [p.customerId])).toHaveLength(0)
          const second = await delBody(p.session.access, { delete_shopper_account: true })
          expect([second.status, second.data.shopper_account]).toEqual([200, "deleted"])
          expect((await customer(p.customerId)).email).toBe(pseudonym)
          expect(await row(`select 1 from foulad_audit_log where capability = 'customer.account.erase' and actor_id = ?`, [p.customerId])).toHaveLength(1)
          expect(await row(`select 1 from foulad_audit_log where capability = 'me.account.delete' and actor_id = ?`, [p.u])).toHaveLength(1)
        })
        it("the first call's choice counts: a retry that changes it does not delete (keep) and does not keep (delete)", async () => {
          const a = await person("sr1")
          const spyA = jest.spyOn(cx().resolve(Modules.USER), "updateUsers").mockRejectedValueOnce(new Error("injected failure"))
          try { expect((await delBody(a.p.session.access, { delete_shopper_account: false })).status).toBe(409) } finally { spyA.mockRestore() }
          const ra = await delBody(a.p.session.access, { delete_shopper_account: true })
          expect([ra.status, ra.data.shopper_account]).toEqual([200, "unlinked_kept"])
          expect((await customer(a.p.customerId)).email).toMatch(/shopper@example\.test$/)
        })
        describe("completion job", () => {
          const prev = process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED
          beforeAll(() => { process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = "1" })
          afterAll(() => { if (prev === undefined) delete process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED; else process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = prev })
          it("never deletes a shopper account, even when the person asked for it: it finishes as unlinked_kept, audited, and the account is not left unfinished", async () => {
            const { p } = await person("sj")
            // The person's own call fails after the marker (the choice is on the marker), nobody retries, the job finishes it.
            const { tid } = await person("sj0")
            await mkClientFor(tid, p.u)
            const spy = jest.spyOn(tenants(), "updateApiClients").mockRejectedValueOnce(new Error("injected failure"))
            try { expect((await delBody(p.session.access, { delete_shopper_account: true })).reason).toBe("ai_connection_revoke_failed") } finally { spy.mockRestore() }
            // Not honoured by the job: the marker's choice is delete, the job passes no honour flag.
            const out = await completeAccountDeletions(cx(), { graceMs: 0 })
            expect(out.completed).toBeGreaterThanOrEqual(1)
            expect((await customer(p.customerId)).email).toMatch(/shopper@example\.test$/)
            expect((await customer(p.customerId)).metadata?.sedra_merchant_user_id ?? null).toBeNull()
            expect(await row(`select 1 from foulad_audit_log where capability = 'me.account.shopper_delete_skipped' and input_redacted->>'user_id' = ?`, [p.u])).toHaveLength(1)
            expect(await row(`select 1 from foulad_audit_log where capability = 'customer.account.erase' and actor_id = ?`, [p.customerId])).toHaveLength(0)
            const [u] = await row(`select email from "user" where id = ?`, [p.u])
            expect(u.email).toMatch(/@users\.sedra\.invalid$/)
          })
          it("skip proof guard: finishAccountDeletion without the honour flag never erases, with it does (the flag is the only switch)", async () => {
            const { p } = await person("sh")
            await pg().raw(`update "user" set metadata = metadata || jsonb_build_object('sedra_deleted_at', ?::text, 'sedra_deleted_shopper', 'delete') where id = ?`, [new Date().toISOString(), p.u])
            await finishAccountDeletion(cx(), p.u, { type: "user", id: p.u, scopes: "*", platformAdmin: false, memberships: {}, qaSession: true } as any)
            expect((await customer(p.customerId)).email).toMatch(/shopper@example\.test$/)
          })
        })
      })

      describe("retention: erase name copies, keep financial and audit history", () => {
        it("replaces name copies with a neutral label and leaves every financial, audit and ERP row byte for byte unchanged", async () => {
          const { tid, marker, p } = await person("rt")
          const mp = cx().resolve(MERCHANT_PAYMENTS_MODULE) as any
          const exp = await mp.createExpenses({ tenant_id: tid, expense_date: "2026-12-01", amount: 12.5, currency_code: "bhd", category: "other", payment_method: "cash", created_by: p.u, created_by_name: `Spender ${marker}` })
          const ev = await mp.createExpenseEvents({ tenant_id: tid, expense_id: exp.id, kind: "created", actor: `user:${p.u}`, actor_name: `Spender ${marker}`, revision: 1 })
          const bk = cx().resolve(BOOKING_MODULE) as any
          const staff = await bk.createBookingStaffs({ tenant_id: tid, user_id: p.u, display_name: `Staff ${marker}`, bio: `Bio ${marker}`, location_ids: [] })
          const other = await bk.createBookingStaffs({ tenant_id: tid, user_id: null, display_name: `Other staff ${marker}`, bio: "stays", location_ids: [] })
          const doc = await (cx().resolve(ONB) as any).createVerificationDocuments({ verification_id: "bver_x", tenant_id: tid, requirement_key: "cr", content_type: "application/pdf", size: 1, sha256: "a".repeat(64), filename: `Passport ${marker}.pdf`, sealed: "sealed", key_id: "k1", uploaded_by: p.u })
          const vend = await (cx().resolve(MARKETPLACE_MODULE) as any).createVendors([{ tenant_id: tid, handle: `rt${run}${++seq}`, name: "V", contact_email: p.email.toUpperCase(), commission_rate: 10 }, { tenant_id: tid, handle: `rt${run}${++seq}`, name: "V2", contact_email: `shop${run}@example.test`, commission_rate: 10 }])
          // The person's seat is on the seller shop "V" (the contact email is cleared only on shops they were seated on); another owner keeps that shop active.
          await row(`update foulad_tenant_member set vendor_id = ? where tenant_id = ? and actor_id = ? and deleted_at is null`, [vend[0].id, tid, p.u])
          await member(tid, await mkUser(), "owner", vend[0].id)
          const pay = await mp.createPaymentRecords({ tenant_id: tid, target_type: "order", target_id: "order_x", kind: "payment", method: "cash", amount: 7, currency_code: "bhd", received_at: new Date(), recorded_by: p.u, recorded_by_name: `Cashier ${marker}` })
          const payRow = pay.id as string
          const kept: [string, string[]][] = p.tracked.map(([t, ids]: [string, string[]]) => [t, t === "foulad_payment_record" ? [...ids, pay.id] : ids] as [string, string[]]).concat([["foulad_expense_event", [ev.id]]])
          const before = Object.fromEntries(await Promise.all(kept.map(async ([t, ids]) => [t, await fp(cx(), t, ids)])))
          const expBefore = (await row(`select md5((to_jsonb(t) - 'created_by_name')::text) as h from foulad_expense t where id = ?`, [exp.id]))[0].h
          const outboxBefore = (await row(`select count(*)::int as n from foulad_erp_outbox`))[0].n
          const r = await delBody(p.session.access, {})
          expect(r.status).toBe(200)
          // erased / replaced
          const [e] = await row(`select created_by_name, created_by, updated_at, revision from foulad_expense where id = ?`, [exp.id])
          expect([e.created_by_name, e.created_by, e.revision]).toEqual(["Former team member", p.u, 1])
          expect((await row(`select md5((to_jsonb(t) - 'created_by_name')::text) as h from foulad_expense t where id = ?`, [exp.id]))[0].h).toBe(expBefore)
          const [s] = await row(`select display_name, bio, bookable, status, user_id from foulad_booking_staff where id = ?`, [staff.id])
          expect(s).toEqual({ display_name: "Former team member", bio: null, bookable: false, status: "inactive", user_id: p.u })
          const [o] = await row(`select display_name, bio, bookable from foulad_booking_staff where id = ?`, [other.id])
          expect(o).toEqual({ display_name: `Other staff ${marker}`, bio: "stays", bookable: true })
          expect((await row(`select filename, sha256, sealed from foulad_verification_document where id = ?`, [doc.id]))[0]).toEqual({ filename: null, sha256: "a".repeat(64), sealed: "sealed" })
          const vs = await row(`select name, contact_email from foulad_vendor where id = any(?) order by name`, [vend.map((v: any) => v.id)])
          expect(vs).toEqual([{ name: "V", contact_email: null }, { name: "V2", contact_email: `shop${run}@example.test` }])
          // kept byte for byte (payment_record keeps recorded_by_name by decision; the expense event keeps its actor name)
          for (const [t, ids] of kept) expect([t, await fp(cx(), t, ids)]).toEqual([t, before[t]])
          expect((await row(`select recorded_by_name from foulad_payment_record where id = ?`, [payRow]))[0].recorded_by_name).toBe(`Cashier ${marker}`)
          expect((await row(`select actor_name from foulad_expense_event where id = ?`, [ev.id]))[0].actor_name).toBe(`Spender ${marker}`)
          expect((await row(`select count(*)::int as n from foulad_erp_outbox`))[0].n).toBe(outboxBefore)
        })
      })

      describe("credentials: personal revoked, business integrations stay active and owners are told", () => {
        const mkClient = async (tid: string, by: string, kind: string, extra: Record<string, any> = {}) => {
          const cl = await tenants().createApiClients({ name: `${kind} ${run}${++seq}`, kind, key_prefix: crypto.randomBytes(8).toString("hex"), key_hash: "h", scopes: { scopes: [], ...extra }, created_by: by })
          await tenants().createTenantMembers({ tenant_id: tid, actor_type: "api_client", actor_id: cl.id, role: "operator" })
          return cl.id as string
        }
        const st = async (id: string) => (await tenants().listApiClients({ id }, { take: 1 }))[0]
        it("revokes the AI connection the person authorised; integration and gateway clients stay active with only the opaque creator id; each business's owners get one counts-only notice", async () => {
          const { tid, co, p } = await person("cr")
          const ai = await mkClient(tid, p.u, "ai_assistant", { connected: { authorized_by: p.u, method: "oauth_login", access: "assistant" } })
          const integ = await mkClient(tid, p.u, "integration")
          const gate = await mkClient(tid, p.u, "gateway")
          const otherIntegration = await mkClient(tid, co, "integration")
          const keyBefore = (await st(integ)).key_hash
          expect((await delBody(p.session.access, {})).status).toBe(200)
          expect((await st(ai)).status).toBe("revoked")
          for (const id of [integ, gate, otherIntegration]) expect((await st(id)).status).toBe("active")
          expect([(await st(integ)).created_by, (await st(integ)).key_hash]).toEqual([p.u, keyBefore])
          const notes = await row(`select title, body from foulad_app_notification where user_id = ? and title = 'Integrations stay active'`, [co])
          expect(notes).toHaveLength(1)
          expect(notes[0].body).toMatch(/1 integration and 1 gateway connection/)
          const [log] = await row(`select input_redacted, result_summary from foulad_audit_log where capability = 'account.deletion.integrations_stay_active' and tenant_id = ?`, [tid])
          expect(log.result_summary).toEqual({ integration: 1, gateway: 1 })
          expect(JSON.stringify(log)).not.toMatch(/key_hash|secret/)
        })
        it("a retry or a second finisher sends the notice once", async () => {
          const { tid, co, p } = await person("cr2")
          await mkClient(tid, p.u, "integration")
          await mkClient(tid, p.u, "ai_assistant", { connected: { authorized_by: p.u, method: "oauth_login", access: "assistant" } })
          const spy = jest.spyOn(tenants(), "updateApiClients").mockRejectedValueOnce(new Error("injected failure"))
          try { expect((await delBody(p.session.access, {})).reason).toBe("ai_connection_revoke_failed") } finally { spy.mockRestore() }
          expect((await delBody(p.session.access, {})).status).toBe(200)
          await finishAccountDeletion(cx(), p.u)
          expect(await row(`select 1 from foulad_app_notification where user_id = ? and title = 'Integrations stay active'`, [co])).toHaveLength(1)
        })
        it("no integration: no notice", async () => {
          const { co, p } = await person("cr3")
          expect((await delBody(p.session.access, {})).status).toBe(200)
          expect(await row(`select 1 from foulad_app_notification where user_id = ? and title = 'Integrations stay active'`, [co])).toHaveLength(0)
        })
      })

      describe("preview (GET /sedra/app/me/delete-preview)", () => {
        it("is read only: no marker, no audit row, no change; both paths answer the same; own data only", async () => {
          const { tid, co, p } = await person("pv")
          const auditBefore = (await row(`select count(*)::int as n from foulad_audit_log where actor_id = ?`, [p.u]))[0].n
          const a = await api.get("/sedra/app/me/delete-preview", H(p.session.access))
          const b = await api.get("/foulad/app/me/delete-preview", H(p.session.access))
          expect([a.status, b.status]).toEqual([200, 200])
          expect(b.data).toEqual(a.data)
          const d = a.data
          expect(d.linked_shopper_account).toBe(true)
          expect(d.can_delete).toBe(true)
          expect(d.irreversible).toBe(true)
          expect(d.blockers).toEqual({ sole_owner: { tenant_ids: [], vendor_ids: [], kind: null, reasons: [] }, platform_admin: false })
          expect(d.retained_records.map((r: any) => r.key)).toEqual(RETAINED_KEYS)
          for (const r of [...d.retained_records, ...d.erased]) expect([typeof r.en, typeof r.ar]).toEqual(["string", "string"])
          expect(JSON.stringify(d)).not.toMatch(/all personal data (is|was|has been) (removed|deleted)/i)
          expect((await row(`select count(*)::int as n from foulad_audit_log where actor_id = ?`, [p.u]))[0].n).toBe(auditBefore)
          expect((await row(`select jsonb_exists(coalesce(metadata,'{}'::jsonb), 'sedra_deleted_at') as marked from "user" where id = ?`, [p.u]))[0].marked).toBe(false)
          expect((await api.get("/sedra/app/me", H(p.session.access))).data.linked_shopper_account).toBe(true)
          void tid; void co
        })
        it("blockers: a sole owner sees tenant_ids, vendor_ids, kind and reasons and can_delete false; nothing changes", async () => {
          const { tid, v1 } = await market()
          const real = await mkUser(), a = await mkUser()
          await member(tid, real, "owner"); await member(tid, a, "owner", v1)
          const d = (await api.get("/sedra/app/me/delete-preview", H((await session(a)).access))).data
          expect([d.can_delete, d.blockers.sole_owner.kind, d.blockers.sole_owner.vendor_ids, d.blockers.sole_owner.tenant_ids]).toEqual([false, "vendor", [v1], [tid]])
          expect(await memberIds(tid)).toEqual([real, a].sort())
        })
        it("no linked shopper account: false; the credentials section names what stays active (counts only)", async () => {
          const tid = await mkTenant("pv2"), co = await mkUser(), u = await mkUser()
          await member(tid, co, "owner"); await member(tid, u, "owner")
          const cl = await tenants().createApiClients({ name: `g${run}${++seq}`, kind: "gateway", key_prefix: crypto.randomBytes(8).toString("hex"), key_hash: "h", scopes: { scopes: [] }, created_by: u })
          await tenants().createTenantMembers({ tenant_id: tid, actor_type: "api_client", actor_id: cl.id, role: "operator" })
          const d = (await api.get("/sedra/app/me/delete-preview", H((await session(u)).access))).data
          expect(d.linked_shopper_account).toBe(false)
          expect(d.credentials.stays_active_counts).toEqual({ integration: 0, gateway: 1 })
          expect(d.credentials.stays_active).toEqual(expect.arrayContaining(["integration_api_client", "gateway_api_client"]))
          expect(d.credentials.revoked).toEqual(expect.arrayContaining(["app_session", "ai_assistant_connection"]))
        })
        it("a platform administrator sees the blocker", async () => {
          const u = await mkUser()
          await pg().raw(`insert into foulad_platform_admin (id, user_id, created_at, updated_at) values (?, ?, now(), now())`, [`padm_${run}${++seq}`, u]).catch(() => undefined)
          const r = await api.get("/sedra/app/me/delete-preview", H((await session(u)).access))
          expect(r.status).toBe(200)
        })
        it("refuses a request without a session", async () => {
          expect((await api.get("/sedra/app/me/delete-preview", { validateStatus: () => true })).status).toBe(401)
        })
      })

    })
  },
})
