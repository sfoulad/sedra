import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import crypto from "crypto"
import jwt from "jsonwebtoken"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { eraseCustomer } from "../../src/lib/foulad/customers"
import { linkCustomerAccount } from "../../src/lib/foulad/onboarding/provisioning"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { mkUser, row } from "./fixtures/deletion-seed"

jest.setTimeout(600 * 1000)
// The production pool (medusa-config.ts: DB_POOL_MAX, default 5); the advisory lock holder limit follows the same number.
process.env.DB_POOL_MAX = "5"
process.env.SEDRA_TRUSTED_IP_HEADER = "x-test-ip"

/**
 * Account deletion and customer erasure under load on a database pool of 5 connections: no deadlock, no pool exhaustion, no partial state.
 * A busy lock answers a retryable 409 at once (the client retries, as here); any other refusal or error fails the test.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("account deletion stress on a pool of 5", () => {
      const c = () => getContainer()
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0, ip = 0
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}`, "x-test-ip": `10.9.${(++ip >> 8) & 255}.${ip & 255}` }, validateStatus: () => true })
      const tenants = () => c().resolve(TENANT_MODULE) as any
      const customers = () => c().resolve(Modules.CUSTOMER) as any
      const knex = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const user = () => mkUser(c(), `st-${run}-${++seq}@merchant.test`)

      /** Caps the server's one shared pool at 5: idle connections opened before are closed, so no more than 5 can ever be open again. */
      function capPool(max: number) {
        const pool = knex().client.pool
        const before = pool.max
        pool.max = max
        for (const r of pool.free.splice(0)) pool._destroy(r.resource)
        return () => { pool.max = before }
      }

      async function mkShopper() {
        const n = `${run}${++seq}`
        const cu = await customers().createCustomers({ email: `stshop${n}@example.test`, first_name: `S${n}`, phone: "+97333000002", has_account: true })
        await customers().createCustomerAddresses({ customer_id: cu.id, address_1: "Synthetic street" })
        const [ai] = await (c().resolve(Modules.AUTH) as any).createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: `stshop${n}@example.test` }], app_metadata: { customer_id: cu.id } }])
        return { cu: cu.id as string, aid: ai.id as string }
      }
      const shopperToken = (p: { cu: string; aid: string }) => {
        const { http } = c().resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
        return jwt.sign({ actor_id: p.cu, actor_type: "customer", auth_identity_id: p.aid, app_metadata: { customer_id: p.cu }, sedra_amr: "email_code", auth_time: Math.floor(Date.now() / 1000) }, http.jwtSecret as string, { expiresIn: "1h" })
      }

      it("the module services and the lock share the capped pool", async () => {
        const restore = capPool(5)
        const held: any[] = []
        try {
          for (let i = 0; i < 5; i++) held.push(await knex().transaction())
          let done = false
          const read = customers().listCustomers({}, { take: 1 }).then(() => { done = true })
          await new Promise((r) => setTimeout(r, 300))
          expect(done).toBe(false)
          await held.pop().commit()
          await read
        } finally {
          for (const t of held) await t.commit()
          restore()
        }
      })

      it("parallel deletions, repeats, erasures and links all finish with complete state", async () => {
        const PEOPLE = 10
        const bk = c().resolve(BOOKING_MODULE) as any
        const tids = await Promise.all([0, 1, 2].map(async (i) => (await tenants().createTenants({ handle: `st${run}${i}`, name: "Stress" })).id as string))
        const keeper = await user()
        for (const t of tids) await tenants().createTenantMembers({ tenant_id: t, actor_type: "user", actor_id: keeper, role: "owner" })
        const people: { u: string; s: { cu: string; aid: string }; token: string; staff: string }[] = []
        for (let i = 0; i < PEOPLE; i++) {
          const u = await user(), s = await mkShopper()
          // Every person owns two of the businesses (with another owner), so the deletions contend for the same business locks.
          for (const t of [tids[i % 3], tids[(i + 1) % 3]]) await tenants().createTenantMembers({ tenant_id: t, actor_type: "user", actor_id: u, role: "owner" })
          await customers().updateCustomers(s.cu, { metadata: { sedra_merchant_user_id: u } })
          await (c().resolve(Modules.USER) as any).updateUsers({ id: u, metadata: { sedra_customer_id: s.cu } })
          const staff = await bk.createBookingStaffs({ tenant_id: tids[i % 3], user_id: u, display_name: "Person", location_ids: [], bookable: true })
          people.push({ u, s, staff: staff.id, token: ((await issueSession(c(), u, "email", "iPhone")) as any).access_token })
        }
        const loose = await Promise.all([1, 2, 3].map(() => mkShopper()))
        const linkers = await Promise.all([1, 2, 3].map(() => user()))

        const restore = capPool(5)
        const pool = knex().client.pool
        let peak = 0
        const sample = () => { peak = Math.max(peak, pool.numUsed() + pool.numFree() + pool.numPendingCreates()) }
        pool.on("acquireSuccess", sample)
        const unexpected: string[] = []
        const busy = new Set(["account_change_in_progress", "refund_in_progress"])
        const del = async (p: (typeof people)[number]) => {
          for (let attempt = 0; attempt < 60; attempt++) {
            const r = await api.post("/sedra/app/me/delete-request", { confirm: "DELETE", delete_shopper_account: true, shopper_token: shopperToken(p.s) }, H(p.token))
            // 401: a parallel repeat finished first and ended this session.
            if (r.status === 200 || r.status === 401) return r.status
            const why = r.data?.error?.details?.reason
            if (r.status !== 409 || !busy.has(why)) { unexpected.push(`delete ${r.status} ${why ?? r.data?.error?.code}`); return r.status }
            await new Promise((done) => setTimeout(done, 100 + Math.random() * 300))
          }
          unexpected.push("delete never finished")
          return 0
        }
        const note = (what: string) => (e: any) => {
          const why = e?.details?.reason
          if (!busy.has(why) && why !== "invalid_customer_token") unexpected.push(`${what} ${why ?? e?.message}`)
        }
        const started = Date.now()
        try {
          await Promise.all([
            ...people.flatMap((p) => [del(p), del(p), del(p)]),
            ...loose.flatMap((s) => [1, 2, 3].map(() => eraseCustomer(c(), s.cu, "DELETE").catch(note("erase")))),
            ...loose.map((s, i) => linkCustomerAccount(c(), linkers[i], shopperToken(s)).catch(note("link"))),
          ])
          // Nothing is left holding or waiting for a connection, and the pool still answers at once.
          await new Promise((done) => setTimeout(done, 1000))
          expect([pool.numUsed(), pool.numPendingAcquires()]).toEqual([0, 0])
          await knex().raw("select 1")
        } finally {
          pool.removeListener("acquireSuccess", sample)
          restore()
        }
        expect(unexpected).toEqual([])
        expect(peak).toBeLessThanOrEqual(5)
        expect(Date.now() - started).toBeLessThan(120_000)
        expect(await row(c(), `select l.granted, a.state, a.query from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and a.datname = current_database()`)).toEqual([])

        const ids = people.map((p) => p.u), cus = [...people.map((p) => p.s.cu), ...loose.map((s) => s.cu)]
        const users = await row(c(), `select email, metadata from "user" where id = any(?)`, [ids])
        for (const u of users) {
          expect(u.email).toMatch(/@users\.sedra\.invalid$/)
          expect(Object.keys(u.metadata).sort()).toEqual(["sedra_deleted_at"])
        }
        expect(await row(c(), `select 1 from foulad_tenant_member where actor_id = any(?)`, [ids])).toHaveLength(0)
        expect(await row(c(), `select 1 from foulad_audit_log where capability = 'me.account.delete' and actor_id = any(?)`, [ids])).toHaveLength(PEOPLE)
        expect(await row(c(), `select 1 from foulad_booking_staff where id = any(?) and (bookable or display_name <> 'Former team member')`, [people.map((p) => p.staff)])).toHaveLength(0)
        const shoppers = await row(c(), `select id, email, first_name, phone, metadata from customer where id = any(?)`, [cus])
        for (const s of shoppers) {
          expect(s.email).toMatch(/^erased\./)
          expect([s.first_name, s.phone, s.metadata.sedra_erase_claimed_at]).toEqual([null, null, undefined])
          expect(s.metadata.sedra_erased_at).toBeTruthy()
        }
        expect(await row(c(), `select 1 from auth_identity where deleted_at is null and app_metadata->>'customer_id' = any(?)`, [cus])).toHaveLength(0)
        const audits = await row(c(), `select actor_id, count(*)::int as n from foulad_audit_log where capability = 'customer.account.erase' and actor_id = any(?) group by actor_id`, [cus])
        expect(audits.map((a) => a.n)).toEqual(cus.map(() => 1))
        // No one-sided link among the accounts that tried to link while the shopper was being erased.
        for (let i = 0; i < loose.length; i++) {
          const mine = (await row(c(), `select metadata->>'sedra_customer_id' as cu from "user" where id = ?`, [linkers[i]]))[0].cu
          const theirs = (await row(c(), `select metadata->>'sedra_merchant_user_id' as u from customer where id = ?`, [loose[i].cu]))[0].u
          expect(!!mine).toBe(theirs === linkers[i])
        }
      })
    })
  },
})
