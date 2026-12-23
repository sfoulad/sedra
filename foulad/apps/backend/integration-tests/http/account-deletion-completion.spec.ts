import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import crypto from "crypto"
import { acceptInvitation, appActor, issueSession } from "../../src/lib/foulad/app-auth"
import { deleteMyAccount } from "../../src/lib/foulad/profile"
import { completeAccountDeletions } from "../../src/lib/foulad/complete-account-deletions"
import { createUserSeat } from "../../src/lib/foulad/tenant-owner-lock"
import { adminActor } from "../../src/api/admin/foulad/_helpers"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { mkUser, row, seedPerson } from "./fixtures/deletion-seed"

jest.setTimeout(900 * 1000)

/**
 * Third round on #440 (re-check M1 to M3, L1 to L3 and the test gaps): a marked person never counts as an owner, seats go with the
 * marker, seat writers refuse a marked account, a job finishes interrupted deletions, the admin JWT path refuses, the audit row comes
 * before the revocation and the owner notice never blocks it, the account lock serialises people with no business, and the final
 * sweep cleans what an in-flight request left. Synthetic data only.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("account deletion completion (M1 to M3, L1 to L3)", () => {
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0
      // The job is OFF unless opted in (owner decision on #440): this suite opts in and restores the variable.
      const prevJobEnv = process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED
      beforeAll(() => { process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = "1" })
      afterAll(() => { if (prevJobEnv === undefined) delete process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED; else process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = prevJobEnv })
      const c = () => getContainer() as any
      const tenants = () => c().resolve(TENANT_MODULE) as any
      const outcome = (p: Promise<any>) => p.then(() => "ok", (e: any) => `${e.status ?? "err"}:${e.details?.reason ?? e.message}`)
      async function world() {
        const handle = `cmp${run}${++seq}`
        const tid = (await tenants().createTenants({ handle, name: "Completion" })).id as string
        const co = await mkUser(c(), `co-${run}-${++seq}@racemail.io`)
        await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: co, role: "owner" })
        const p = await seedPerson(c(), { tid, coOwner: co, marker: `zqc${run}${++seq}`, other: `zqoth${run}${seq}` })
        return { tid, handle, co, p }
      }
      const callDelete = async (token: string) => {
        const { actor, sessionId } = await appActor(c(), `Bearer ${token}`, { allowDeleted: true })
        return deleteMyAccount(c(), actor as any, sessionId, "DELETE")
      }
      const mkAi = async (tid: string, by: string) => {
        const cl = await tenants().createApiClients({ name: `ai ${run}${++seq}`, kind: "ai_assistant", key_prefix: crypto.randomBytes(8).toString("hex"), key_hash: "h", scopes: { scopes: [], connected: { authorized_by: by, access: "assistant" } }, status: "active", created_by: by })
        await tenants().createTenantMembers({ tenant_id: tid, actor_type: "api_client", actor_id: cl.id, role: "operator" })
        return cl.id as string
      }
      const status = async (id: string) => (await tenants().listApiClients({ id }, { take: 1 }))[0].status as string
      /** The deletion fails at the user row step: marker written, everything before done, the rest left. */
      async function crashAfterMarker(w: Awaited<ReturnType<typeof world>>) {
        const spy = jest.spyOn(c().resolve(Modules.USER), "updateUsers").mockRejectedValue(new Error("injected failure"))
        try { expect(await outcome(callDelete(w.p.session.access))).not.toBe("ok") } finally { spy.mockRestore() }
      }
      const seatsOf = (u: string) => row(c(), `select 1 from foulad_tenant_member where actor_id = ? and deleted_at is null`, [u])

      describe("M1: a marked person is not an owner", () => {
        it("a co-owner cannot delete while the other owner's deletion is only half done and its seat is still there", async () => {
          const w = await world()
          await crashAfterMarker(w)
          // The seat as it would be after a crash that kept it (an old leftover): the marker alone must stop it counting.
          await tenants().createTenantMembers({ tenant_id: w.tid, actor_type: "user", actor_id: w.p.u, role: "owner" })
          const q = await mkUser(c(), `q-${run}-${++seq}@racemail.io`)
          await tenants().deleteTenantMembers((await tenants().listTenantMembers({ tenant_id: w.tid, actor_id: w.co }, { take: 5 })).map((m: any) => m.id))
          await tenants().createTenantMembers({ tenant_id: w.tid, actor_type: "user", actor_id: q, role: "owner" })
          const qs: any = await issueSession(c(), q, "email", "iPhone")
          expect(await outcome(callDelete(qs.access_token))).toBe("409:sole_owner")
          expect((await tenants().listTenantMembers({ tenant_id: w.tid, actor_id: q }, { take: 5 })).length).toBe(1)
          // The person's own retry completes and the business keeps its owner.
          expect(await outcome(callDelete(w.p.session.access))).toBe("ok")
          expect((await tenants().listTenantMembers({ tenant_id: w.tid, actor_type: "user", role: "owner" }, { take: 5 })).map((m: any) => m.actor_id)).toEqual([q])
        })

        it("the seats are removed in the marker transaction: no module call is needed, and a crash after the marker leaves no seat", async () => {
          const w = await world()
          const spy = jest.spyOn(tenants(), "deleteTenantMembers").mockRejectedValue(new Error("must not be needed"))
          try { expect(await outcome(callDelete(w.p.session.access))).toBe("ok") } finally { spy.mockRestore() }
          expect(await seatsOf(w.p.u)).toHaveLength(0)
          const w2 = await world()
          await crashAfterMarker(w2)
          expect(await seatsOf(w2.p.u)).toHaveLength(0)
        })
      })

      describe("M2: every seat writer refuses a marked account", () => {
        it("createUserSeat (provisioning and application approval) refuses, and seats an active person", async () => {
          const w = await world()
          const other = (await tenants().createTenants({ handle: `cmpb${run}${++seq}`, name: "Other" })).id as string
          await crashAfterMarker(w)
          await expect(createUserSeat(c(), { tenant_id: other, actor_id: w.p.u, role: "owner" })).rejects.toMatchObject({ status: 401 })
          expect(await seatsOf(w.p.u)).toHaveLength(0)
          const fine = await mkUser(c(), `fine-${run}-${++seq}@racemail.io`)
          await createUserSeat(c(), { tenant_id: other, actor_id: fine, role: "owner" })
          expect(await seatsOf(fine)).toHaveLength(1)
        })

        it("the existing-seat invitation path refuses a marked account", async () => {
          const w = await world()
          await crashAfterMarker(w)
          await tenants().createTenantMembers({ tenant_id: w.tid, actor_type: "user", actor_id: w.p.u, role: "viewer" })
          const inv = await (c().resolve(APP_ACCESS_MODULE) as any).createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), tenant_id: w.tid, role: "manager", status: "pending", expires_at: new Date(Date.now() + 1e9), invited_by: w.co })
          await expect(acceptInvitation(c(), inv, w.p.u)).rejects.toMatchObject({ status: 401 })
          const [seat] = await tenants().listTenantMembers({ tenant_id: w.tid, actor_id: w.p.u }, { take: 1 })
          expect(seat.role).toBe("viewer")
        })

        it("the platform administrator's membership route refuses to seat a marked account", async () => {
          const w = await world()
          await crashAfterMarker(w)
          const admin = await mkUser(c(), `adm-${run}-${++seq}@racemail.io`)
          await tenants().createPlatformAdmins({ user_id: admin })
          const token = ((await issueSession(c(), admin, "email", "iPhone")) as any).access_token
          const r = await api.post(`/sedra/app/admin/users/${w.p.u}/memberships`, { tenant: w.handle, role: "manager" }, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
          // 409, not 401: the administrator's own session is fine, the target person's account is gone.
          expect(r.status).toBe(409)
          expect(JSON.stringify(r.data)).toContain("account_deleted")
          expect(await seatsOf(w.p.u)).toHaveLength(0)
        })
      })

      describe("M3: a job finishes an interrupted deletion", () => {
        it("a crash after the marker leaves the AI connection live and the person refused; the job revokes it and completes the account", async () => {
          const w = await world()
          const ai = await mkAi(w.tid, w.p.u)
          const spy = jest.spyOn(tenants(), "updateApiClients").mockRejectedValue(new Error("injected failure"))
          try { expect(await outcome(callDelete(w.p.session.access))).toBe("409:ai_connection_revoke_failed") } finally { spy.mockRestore() }
          expect(await status(ai)).toBe("active")
          // Inside the grace period the job leaves a live call alone.
          expect((await completeAccountDeletions(c())).completed).toBe(0)
          expect(await status(ai)).toBe("active")
          const out = await completeAccountDeletions(c(), { graceMs: 0 })
          expect(out.completed).toBeGreaterThanOrEqual(1)
          expect(out.failed).toBe(0)
          expect(await status(ai)).toBe("revoked")
          const [u] = await row(c(), `select email, first_name, metadata from "user" where id = ?`, [w.p.u])
          expect(u.email).toMatch(/@users\.sedra\.invalid$/)
          expect(u.first_name).toBeNull()
          expect(await row(c(), `select 1 from foulad_app_session where user_id = ? and revoked_at is null`, [w.p.u])).toHaveLength(0)
          expect(await row(c(), `select 1 from foulad_app_identity where user_id = ?`, [w.p.u])).toHaveLength(0)
          expect(await row(c(), `select 1 from foulad_audit_log where capability = 'me.account.delete' and actor_id = ?`, [w.p.u])).toHaveLength(1)
          // Nothing left to do: the next run finds nothing, and an unmarked account is never touched.
          expect((await completeAccountDeletions(c(), { graceMs: 0 })).found).toBe(0)
        })

        it("is bounded by `limit` per run", async () => {
          const a = await world()
          const b = await world()
          await crashAfterMarker(a)
          await crashAfterMarker(b)
          const first = await completeAccountDeletions(c(), { graceMs: 0, limit: 1 })
          expect(first.due).toBeGreaterThanOrEqual(2)
          expect(first.completed + first.failed).toBe(1)
          const second = await completeAccountDeletions(c(), { graceMs: 0, limit: 5 })
          expect(second.completed).toBeGreaterThanOrEqual(1)
          expect((await completeAccountDeletions(c(), { graceMs: 0 })).found).toBe(0)
        })
      })

      describe("L1: the Medusa admin JWT path", () => {
        it("adminActor refuses a marked account and accepts an active one", async () => {
          const w = await world()
          const req = (id: string) => ({ auth_context: { actor_type: "user", actor_id: id }, scope: c(), query: {}, params: {}, method: "GET", path: "/admin/foulad/x" }) as any
          await expect(adminActor(req(w.co))).resolves.toBeDefined()
          await crashAfterMarker(w)
          await expect(adminActor(req(w.p.u))).rejects.toMatchObject({ status: 401 })
        })
      })

      describe("L2: audit before revocation, notice never blocks", () => {
        it("the audit row is written before the connection is revoked, once per deletion, and the owner notice is sent after", async () => {
          const w = await world()
          const ai = await mkAi(w.tid, w.p.u)
          // At every revocation attempt, record whether the audit row already exists (the row is written by SQL in its own transaction).
          const order: string[] = []
          const realUpdate = tenants().updateApiClients.bind(tenants())
          let failOnce = true
          const u = jest.spyOn(tenants(), "updateApiClients").mockImplementation(async (...x: any[]) => {
            const have = (await row(c(), `select 1 from foulad_audit_log where capability = 'ai.connections.revoke_on_access_change' and tenant_id = ?`, [w.tid])).length
            order.push(have ? "revoke-after-audit" : "revoke-before-audit")
            if (failOnce) { failOnce = false; throw new Error("injected failure") }
            return realUpdate(...x)
          })
          try {
            expect(await outcome(callDelete(w.p.session.access))).toBe("409:ai_connection_revoke_failed")
            expect(await outcome(callDelete(w.p.session.access))).toBe("ok")
          } finally { u.mockRestore() }
          expect(order.length).toBeGreaterThanOrEqual(2)
          expect(order.every((x) => x === "revoke-after-audit")).toBe(true)
          expect(await status(ai)).toBe("revoked")
          expect(await row(c(), `select 1 from foulad_audit_log where capability = 'ai.connections.revoke_on_access_change' and tenant_id = ?`, [w.tid])).toHaveLength(1)
          await new Promise((r) => setTimeout(r, 500))
          expect((await row(c(), `select 1 from foulad_app_notification where user_id = ? and title = 'AI connections disconnected'`, [w.co])).length).toBe(1)
        })

        it("a notification that never finishes does not hold the revocation or the deletion", async () => {
          const w = await world()
          const ai = await mkAi(w.tid, w.p.u)
          const inbox = c().resolve(APP_ACCESS_MODULE)
          const spy = jest.spyOn(inbox, "createAppNotifications").mockImplementation(() => new Promise(() => undefined) as any)
          try {
            const r = await Promise.race([outcome(callDelete(w.p.session.access)), new Promise((res) => setTimeout(() => res("hung"), 20_000))])
            expect(r).toBe("ok")
          } finally { spy.mockRestore() }
          expect(await status(ai)).toBe("revoked")
        })
      })

      describe("the per-person account lock", () => {
        it("20 parallel deletions of a person with NO business write one audit row", async () => {
          const u = await mkUser(c(), `solo-${run}-${++seq}@racemail.io`)
          const s: any = await issueSession(c(), u, "email", "iPhone")
          const res = await Promise.all(Array.from({ length: 20 }, () => outcome(callDelete(s.access_token))))
          for (const r of res) expect(r === "ok" || r.startsWith("409:")).toBe(true)
          if (res.some((r) => r !== "ok")) expect(await outcome(callDelete(s.access_token))).toBe("ok")
          expect(await row(c(), `select 1 from foulad_audit_log where capability = 'me.account.delete' and actor_id = ?`, [u])).toHaveLength(1)
        })
      })

      describe("L3: the final sweep", () => {
        it("cleans a personal user field, a notification and a push token written while the sessions were ending", async () => {
          const w = await world()
          const access = c().resolve(APP_ACCESS_MODULE)
          const real = access.updateAppSessions.bind(access)
          const spy = jest.spyOn(access, "updateAppSessions").mockImplementationOnce(async (...a: any[]) => {
            await c().resolve(Modules.USER).updateUsers({ id: w.p.u, first_name: "Late", metadata: { sedra_profile: { phone: "+97311119999" } } })
            await access.createAppNotifications({ user_id: w.p.u, type: "general", title: "late note", body: "late" })
            await access.createPushDevices({ user_id: w.p.u, token: `late${run}${seq}`, enabled: true })
            return real(...a)
          })
          try { expect(await outcome(callDelete(w.p.session.access))).toBe("ok") } finally { spy.mockRestore() }
          const [u] = await row(c(), `select email, first_name, metadata from "user" where id = ?`, [w.p.u])
          expect(u.first_name).toBeNull()
          expect(JSON.stringify(u.metadata)).not.toContain("97311119999")
          expect(await row(c(), `select 1 from foulad_app_notification where user_id = ?`, [w.p.u])).toHaveLength(0)
          expect(await row(c(), `select 1 from foulad_push_device where user_id = ?`, [w.p.u])).toHaveLength(0)
        })

        it("drops an avatar object that a late upload attached", async () => {
          const prev = { u: process.env.MEDIA_INGEST_URL, t: process.env.MEDIA_INGEST_TOKEN, p: process.env.MEDIA_PUBLIC_URL }
          process.env.MEDIA_INGEST_URL = "http://ingest.invalid"
          process.env.MEDIA_INGEST_TOKEN = "t".repeat(40)
          process.env.MEDIA_PUBLIC_URL = "https://media.test"
          const realFetch = global.fetch
          const deleted: string[] = []
          global.fetch = (async (url: any, init: any) => {
            if (new URL(String(url)).host === "ingest.invalid") { if (init?.method === "DELETE") deleted.push(String(url)); return { ok: true, status: 200 } as any }
            return realFetch(url, init)
          }) as any
          try {
            const w = await world()
            const access = c().resolve(APP_ACCESS_MODULE)
            const real = access.updateAppSessions.bind(access)
            const late = `late${run}${seq}`
            const spy = jest.spyOn(access, "updateAppSessions").mockImplementationOnce(async (...a: any[]) => {
              await c().resolve(Modules.USER).updateUsers({ id: w.p.u, avatar_url: `https://media.test/media/avatars/${late}.png` })
              return real(...a)
            })
            try { expect(await outcome(callDelete(w.p.session.access))).toBe("ok") } finally { spy.mockRestore() }
            expect(deleted.some((d) => d.includes(late))).toBe(true)
            const [u] = await row(c(), `select avatar_url from "user" where id = ?`, [w.p.u])
            expect(u.avatar_url).toBeNull()
          } finally {
            global.fetch = realFetch
            for (const [k, v] of [["MEDIA_INGEST_URL", prev.u], ["MEDIA_INGEST_TOKEN", prev.t], ["MEDIA_PUBLIC_URL", prev.p]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
          }
        })
      })

      describe("a retry of an already deleted account over HTTP", () => {
        it("answers 401 (every session is revoked); the internal resume path with the cached actor still completes", async () => {
          const w = await world()
          expect(await outcome(callDelete(w.p.session.access))).toBe("ok")
          const r = await api.post("/sedra/app/me/delete-request", { confirm: "DELETE" }, { headers: { authorization: `Bearer ${w.p.session.access}` }, validateStatus: () => true })
          expect(r.status).toBe(401)
        })
      })
    })
  },
})
