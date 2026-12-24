import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import crypto from "crypto"
import { appActor, acceptInvitation, issueSession } from "../../src/lib/foulad/app-auth"
import { deleteMyAccount } from "../../src/lib/foulad/profile"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { withTenantOwnerLock } from "../../src/lib/foulad/tenant-owner-lock"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"

jest.setTimeout(900 * 1000)

/**
 * Account deletion racing every other path that can remove or demote an owner seat (set_role, remove, invitation
 * acceptance, the platform administrator's membership route) on real Postgres. All of them take the same per-business
 * lock (tenant-owner-lock.ts) and re-read the seats inside it, so exactly one of two conflicting requests wins and a
 * business or vendor is never left without an owner. Many iterations each; synthetic data only.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    // The randomised loops below are probabilistic smoke tests: the race windows are tight, and with the lock removed from some paths
    // (set_role, the invitation demotion) they still pass on most runs (review of #440, N6). They are NOT the guard for the lock. The guard
    // is the deterministic group "every path takes the per-business lock", which holds the lock and asserts each writer waits for it.
    describe("account deletion vs owner demotion and removal", () => {
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      const N = Number(process.env.SEDRA_RACE_ITERATIONS || 10)
      let seq = 0, tid = "", handle = "", vendorId = ""
      let n = 0
      const tenants = () => getContainer().resolve(TENANT_MODULE) as any
      async function mkUser() {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email: `race-${run}-${++seq}@racemail.io` }] } as any })
        return result[0].id as string
      }
      /** A fresh owner pair (business kind) or vendor pair (vendor kind) in the shared tenant; any earlier seat is removed. */
      async function pair(kind: "business" | "vendor") {
        const old = await tenants().listTenantMembers({ tenant_id: tid, actor_type: "user" }, { take: 500 })
        if (old.length) await tenants().deleteTenantMembers(old.map((m: any) => m.id))
        const a = await mkUser(), b = await mkUser()
        const vendor_id = kind === "vendor" ? vendorId : null
        await tenants().createTenantMembers([{ tenant_id: tid, actor_type: "user", actor_id: a, role: "owner", vendor_id }, { tenant_id: tid, actor_type: "user", actor_id: b, role: "owner", vendor_id }])
        if (kind === "vendor") await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: await mkUser(), role: "owner" })
        return { a, b, vendor_id }
      }
      const ownersLeft = async (vendor_id: string | null) =>
        (await tenants().listTenantMembers({ tenant_id: tid, actor_type: "user", role: "owner" }, { take: 500 })).filter((m: any) => (m.vendor_id ?? null) === vendor_id).length
      const status = async (p: Promise<any>) => p.then(() => "ok", (e: any) => `${e.status ?? "err"}:${e.details?.reason ?? e.message}`)
      const del = async (userId: string) => {
        const s: any = await issueSession(getContainer(), userId, "email", "iPhone")
        const { actor, sessionId } = await appActor(getContainer(), `Bearer ${s.access_token}`, { allowDeleted: true })
        return deleteMyAccount(getContainer(), actor as any, sessionId, "DELETE")
      }
      const actorOf = (id: string, vendor?: string | null) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tid]: "owner" as const }, ...(vendor ? { vendorScopes: { [tid]: vendor } } : {}) })
      const cap = (userId: string, capability: string, input: any, vendor?: string | null) =>
        invoke(getContainer(), actorOf(userId, vendor) as any, { capability, tenant: handle, input, idempotency_key: `race-${run}-${++n}` }, { channel: "test" }).then((r: any) => {
          if (!r.ok) throw Object.assign(new Error(r.error?.message ?? "capability failed"), { status: r.error?.code === "conflict" ? 409 : 500, details: r.error?.details })
          return r
        })
      async function memberOf(userId: string) {
        return (await tenants().listTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: userId }, { take: 1 }))[0]
      }

      beforeAll(async () => {
        const c = getContainer()
        handle = `race${Date.now()}`
        const t: any = await provisionTenant(c, { handle, name: "Race Market", currency_code: "bhd" } as any)
        tid = t.tenant.id
        await tenants().updateTenants({ id: tid, mode: "marketplace", settings: { accepting_vendors: true } })
        const v = await (c.resolve(MARKETPLACE_MODULE) as any).createVendors({ tenant_id: tid, handle: `rv${Date.now()}`, name: "Race Vendor", commission_rate: 10 })
        vendorId = v.id
      })

      /** One conflicting pair: `x` is run together with `y`; afterwards exactly one of them must have won and an owner must remain. */
      async function raceLoop(kind: "business" | "vendor", build: (p: { a: string; b: string; vendor_id: string | null; seatOfB: string }) => [() => Promise<any>, () => Promise<any>]) {
        const outcomes: string[] = []
        for (let i = 0; i < N; i++) {
          const p = await pair(kind)
          const [x, y] = build({ ...p, seatOfB: (await memberOf(p.b)).id })
          const res = await Promise.all([status(x()), status(y())])
          outcomes.push(res.map((r) => (r === "ok" ? "ok" : r.startsWith("409:") ? "refused" : r)).sort().join(","))
          expect(await ownersLeft(p.vendor_id)).toBeGreaterThanOrEqual(1)
        }
        expect(outcomes).toEqual(Array(N).fill("ok,refused"))
      }

      it("deletion vs set_role: A deletes while A demotes B (business owners)", () =>
        raceLoop("business", ({ a, seatOfB }) => [() => del(a), () => cap(a, "team.members.set_role", { member_id: seatOfB, role: "manager" })]))

      it("deletion vs set_role: the same for two owners of one vendor", () =>
        raceLoop("vendor", ({ a, seatOfB, vendor_id }) => [() => del(a), () => cap(a, "team.members.set_role", { member_id: seatOfB, role: "manager" }, vendor_id)]))

      it("deletion vs remove: A deletes while A removes B", () =>
        raceLoop("business", ({ a, seatOfB }) => [() => del(a), () => cap(a, "team.members.remove", { member_id: seatOfB })]))

      it("remove vs remove: A removes B while B removes A", () =>
        raceLoop("business", ({ a, b, seatOfB }) => [
          () => cap(a, "team.members.remove", { member_id: seatOfB }),
          async () => cap(b, "team.members.remove", { member_id: (await memberOf(a)).id }),
        ]))

      it("deletion vs invitation acceptance: A deletes while B accepts an invitation that demotes B", () =>
        raceLoop("business", ({ a, b }) => [
          () => del(a),
          async () => {
            const inv = await (getContainer().resolve(APP_ACCESS_MODULE) as any).createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), tenant_id: tid, role: "manager", status: "pending", expires_at: new Date(Date.now() + 1e9), invited_by: a })
            return acceptInvitation(getContainer(), inv, b)
          },
        ]))

      it("deletion vs an invitation that moves B from the business to a vendor seat", () =>
        raceLoop("business", ({ a, b }) => [
          () => del(a),
          async () => {
            const inv = await (getContainer().resolve(APP_ACCESS_MODULE) as any).createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), tenant_id: tid, role: "owner", vendor_id: vendorId, status: "pending", expires_at: new Date(Date.now() + 1e9), invited_by: a })
            return acceptInvitation(getContainer(), inv, b)
          },
        ]))

      it("deletion vs the platform administrator's membership route: A deletes while an administrator demotes B", async () => {
        const admin = await mkUser()
        await tenants().createPlatformAdmins({ user_id: admin })
        const adminToken = ((await issueSession(getContainer(), admin, "email", "iPhone")) as any).access_token
        const H = { headers: { authorization: `Bearer ${adminToken}` }, validateStatus: () => true }
        const outcomes: string[] = []
        const rounds = Math.min(N, 10)
        for (let i = 0; i < rounds; i++) {
          const p = await pair("business")
          const demote = () => api.post(`/sedra/app/admin/users/${p.b}/memberships`, { tenant: handle, role: "manager" }, H).then((r: any) => (r.status === 200 ? "ok" : `${r.status}:${r.data?.error?.details?.reason ?? r.data?.error?.message}`))
          const res = await Promise.all([status(del(p.a)), demote()])
          outcomes.push(res.map((r) => (r === "ok" ? "ok" : r.startsWith("409") ? "refused" : r)).sort().join(","))
          expect(await ownersLeft(null)).toBeGreaterThanOrEqual(1)
        }
        expect(outcomes).toEqual(Array(rounds).fill("ok,refused"))
      })

      /** Holds the per-business lock of `tenantIds`, starts `start`, proves it did not finish while the lock was held, releases, returns its outcome. */
      async function blockedWhileLocked(start: () => Promise<any>, tenantIds: string[] = [tid]) {
        let settled = false
        let p: Promise<string> = Promise.resolve("never started")
        await withTenantOwnerLock(getContainer(), tenantIds, async () => {
          p = status(start())
          void p.then(() => { settled = true })
          await new Promise((r) => setTimeout(r, 1500))
        })
        const during = settled
        return { during, outcome: await p }
      }

      describe("every path takes the per-business lock (deterministic)", () => {
        const cases: [string, (p: { a: string; b: string; seatOfB: string }) => Promise<any>][] = [
          ["account deletion", ({ a }) => del(a)],
          ["team.members.set_role", ({ a, seatOfB }) => cap(a, "team.members.set_role", { member_id: seatOfB, role: "manager" })],
          ["team.members.remove", ({ a, seatOfB }) => cap(a, "team.members.remove", { member_id: seatOfB })],
          ["invitation acceptance by an existing member", async ({ a, b }) => {
            const inv = await (getContainer().resolve(APP_ACCESS_MODULE) as any).createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), tenant_id: tid, role: "manager", status: "pending", expires_at: new Date(Date.now() + 1e9), invited_by: a })
            return acceptInvitation(getContainer(), inv, b)
          }],
          ["the platform administrator's membership route", async ({ b }) => {
            const admin = await mkUser()
            await tenants().createPlatformAdmins({ user_id: admin })
            const token = ((await issueSession(getContainer(), admin, "email", "iPhone")) as any).access_token
            const r = await api.post(`/sedra/app/admin/users/${b}/memberships`, { tenant: handle, role: "manager" }, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
            if (r.status !== 200) throw Object.assign(new Error("refused"), { status: r.status })
            return r.data
          }],
        ]
        it.each(cases)("%s waits for the lock and then completes", async (_name, start) => {
          const p = await pair("business")
          const r = await blockedWhileLocked(async () => start({ ...p, seatOfB: (await memberOf(p.b)).id }))
          expect(r.during).toBe(false)
          expect(r.outcome).toBe("ok")
        })
      })

      it("a membership added between the early check and the lock is seen: the deletion widens the lock set and re-checks", async () => {
        // A is not a sole owner of the business. A second business where A is the only owner exists, but the first read of A's
        // memberships does not show it (a membership added after that read). The lock must then cover it and the deletion is refused.
        const p = await pair("business")
        const other = (await tenants().createTenants({ handle: `race2${run}${++seq}`, name: "Race Other" })).id as string
        await tenants().createTenantMembers({ tenant_id: other, actor_type: "user", actor_id: p.a, role: "owner" })
        const s: any = await issueSession(getContainer(), p.a, "email", "iPhone")
        const { actor, sessionId } = await appActor(getContainer(), `Bearer ${s.access_token}`, { allowDeleted: true })
        const svc = tenants()
        const real = svc.listTenantMembers.bind(svc)
        let hidden = false
        const spy = jest.spyOn(svc, "listTenantMembers").mockImplementation(async (f: any, o: any) => {
          const rows = await real(f, o)
          if (!hidden && f?.actor_id === p.a && !f.tenant_id) { hidden = true; return rows.filter((m: any) => m.tenant_id !== other) }
          return rows
        })
        try {
          // While another holder has `other` locked, a correct deletion must wait for it (it widened to that key); one that ignored it would not.
          const r = await blockedWhileLocked(() => deleteMyAccount(getContainer(), actor as any, sessionId, "DELETE").catch((e: any) => { throw e }), [other])
          expect(r.during).toBe(false)
          expect(r.outcome).toBe("409:sole_owner")
        } finally { spy.mockRestore() }
        expect(await memberOf(p.a)).toBeTruthy()
      })
    })
  },
})
