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
import { issueSession as _is } from "../../src/lib/foulad/app-auth"
import { completeAccountDeletions } from "../../src/lib/foulad/complete-account-deletions"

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
    describe("account deletion: owner guards per path (marked co-owner, vendor and business kinds)", () => {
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
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email: email ?? `del-${run}-${++seq}@racemail.io`, ...extra }] } as any })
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

      // A marked co-owner is a person whose deletion started (marker) and whose stale owner seat may still exist: they never count as the owner who stays.
      const mark = (u: string) => pg().raw(`update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_deleted_at', ?::text) where id = ?`, [new Date(Date.now() - 3600_000).toISOString(), u])
      const admin = async () => {
        const a = await mkUser()
        await tenants().createPlatformAdmins({ user_id: a })
        return (await session(a)).access
      }
      const adminSet = async (token: string, user: string, handle: string, body: Record<string, any>) => {
        const r = await api.post(`/sedra/app/admin/users/${user}/memberships`, { tenant: handle, ...body }, H(token))
        return { status: r.status, text: JSON.stringify(r.data).slice(0, 300) }
      }

      describe("administrator membership route: the only LIVE owner is never removed or demoted", () => {
        const cases: ["business" | "vendor", Record<string, any>][] = [["business", { remove: true }], ["business", { role: "manager" }], ["vendor", { remove: true }]]
        for (const [kind, change] of cases) {
          it(`${kind} kind, ${"remove" in change ? "remove" : "demote"}: refused while the co-owner is marked; allowed once a second LIVE owner of that kind exists`, async () => {
            const { tid, v1 } = await market()
            const t = (await tenants().listTenants({ id: tid }, { take: 1 }))[0]
            const live = await mkUser(), gone = await mkUser(), vendor_id = kind === "vendor" ? v1 : null
            await member(tid, live, "owner", vendor_id); await member(tid, gone, "owner", vendor_id)
            if (kind === "vendor") await member(tid, await mkUser(), "owner")
            await mark(gone)
            const token = await admin()
            const r = await adminSet(token, live, t.handle, change)
            expect(r.status).toBe(409)
            expect(await row(`select 1 from foulad_tenant_member where actor_id = ? and role = 'owner' and deleted_at is null`, [live])).toHaveLength(1)
            // control: a second LIVE owner of the same kind makes the same call succeed, so the guard is what stopped it
            await member(tid, await mkUser(), "owner", vendor_id)
            const ok = await adminSet(token, live, t.handle, change)
            expect([ok.status, ok.status === 200 ? "" : ok.text]).toEqual([200, ""])
          })
        }
      })

      describe("person deletion and completion job: a marked co-owner does not satisfy the owner check (vendor kind too)", () => {
        it("vendor kind: the live vendor owner cannot delete while the other vendor owner is marked", async () => {
          const { tid, v1 } = await market()
          const real = await mkUser(), live = await mkUser(), gone = await mkUser()
          await member(tid, real, "owner"); await member(tid, live, "owner", v1); await member(tid, gone, "owner", v1)
          await mark(gone)
          const r = await del((await session(live)).access)
          expect([r.status, r.reason, r.data.error.details.kind, r.data.error.details.vendor_ids]).toEqual([409, "sole_owner", "vendor", [v1]])
          expect(await memberIds(tid)).toEqual([real, live, gone].sort())
        })
        it("business kind: the live business owner cannot delete while the other owner is marked", async () => {
          const tid = await mkTenant("bk")
          const live = await mkUser(), gone = await mkUser()
          await member(tid, live, "owner"); await member(tid, gone, "owner")
          await mark(gone)
          const r = await del((await session(live)).access)
          expect([r.status, r.reason, r.data.error.details.kind]).toEqual([409, "sole_owner", "business"])
        })
        describe("job", () => {
          const prev = process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED
          beforeAll(() => { process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = "1" })
          afterAll(() => { if (prev === undefined) delete process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED; else process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = prev })
          it("vendor kind: two marked owners of one vendor and no live owner: the job completes neither and leaves both seats (no ownerless active vendor)", async () => {
            const { tid, v1 } = await market()
            const real = await mkUser(), a = await mkUser(), b = await mkUser()
            await member(tid, real, "owner"); await member(tid, a, "owner", v1); await member(tid, b, "owner", v1)
            await mark(a); await mark(b)
            const out = await completeAccountDeletions(getContainer() as any, { graceMs: 0 })
            expect(out.skipped_sole_owner).toBeGreaterThanOrEqual(1)
            expect(await row(`select 1 from foulad_tenant_member where tenant_id = ? and vendor_id = ? and role = 'owner' and deleted_at is null`, [tid, v1])).toHaveLength(2)
          })
          it("vendor kind: with a live owner next to the marked one, the job completes the marked person and the live owner keeps the vendor", async () => {
            const { tid, v1 } = await market()
            const real = await mkUser(), live = await mkUser(), gone = await mkUser()
            await member(tid, real, "owner"); await member(tid, live, "owner", v1); await member(tid, gone, "owner", v1)
            await mark(gone)
            const out = await completeAccountDeletions(getContainer() as any, { graceMs: 0 })
            expect(out.completed).toBeGreaterThanOrEqual(1)
            expect((await memberIds(tid))).toEqual([live, real].sort())
          })
        })
      })

    })
  },
})
