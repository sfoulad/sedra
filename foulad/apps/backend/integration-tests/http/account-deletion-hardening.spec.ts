import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import crypto from "crypto"
import { acceptInvitation, appActor, issueSession, refreshSession } from "../../src/lib/foulad/app-auth"
import { deleteMyAccount } from "../../src/lib/foulad/profile"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { mkUser, row, seedPerson } from "./fixtures/deletion-seed"

jest.setTimeout(900 * 1000)

/**
 * Second review of #440 (N1 to N4): AI connection revocation is retryable and durable, a deleted-marked account is refused everywhere
 * while the erasure runs, a retry after the recent-sign-in window completes, and parallel deletions write one audit row.
 * Synthetic data only.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("account deletion hardening (N1 to N4)", () => {
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0
      const c = () => getContainer() as any
      const tenants = () => c().resolve(TENANT_MODULE) as any
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      async function world() {
        const tid = (await tenants().createTenants({ handle: `hard${run}${++seq}`, name: "Hardening" })).id as string
        const co = await mkUser(c(), `co-${run}-${++seq}@racemail.io`)
        await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: co, role: "owner" })
        const marker = `zqh${run}${++seq}`
        const p = await seedPerson(c(), { tid, coOwner: co, marker, other: `zqoth${run}${seq}` })
        return { tid, co, marker, p }
      }
      const callDelete = async (token: string) => {
        const { actor, sessionId } = await appActor(c(), `Bearer ${token}`, { allowDeleted: true })
        return deleteMyAccount(c(), actor as any, sessionId, "DELETE")
      }
      const outcome = (p: Promise<any>) => p.then(() => "ok", (e: any) => `${e.status ?? "err"}:${e.details?.reason ?? e.message}`)
      const mkAi = async (tid: string, by: string) => {
        const cl = await tenants().createApiClients({ name: `ai ${run}${++seq}`, kind: "ai_assistant", key_prefix: crypto.randomBytes(8).toString("hex"), key_hash: "h", scopes: { scopes: [], connected: { authorized_by: by, access: "assistant" } }, status: "active", created_by: by })
        await tenants().createTenantMembers({ tenant_id: tid, actor_type: "api_client", actor_id: cl.id, role: "operator" })
        return cl.id as string
      }
      const status = async (id: string) => (await tenants().listApiClients({ id }, { take: 1 }))[0].status as string

      describe("N1: AI connection revocation", () => {
        it("a failed revocation stops the deletion (retryable); the retry revokes, audits and notifies the owners", async () => {
          const { tid, co, p } = await world()
          const ai = await mkAi(tid, p.u)
          const spy = jest.spyOn(tenants(), "updateApiClients").mockRejectedValueOnce(new Error("injected failure"))
          try { expect(await outcome(callDelete(p.session.access))).toBe("409:ai_connection_revoke_failed") } finally { spy.mockRestore() }
          expect(await status(ai)).toBe("active")
          expect(await outcome(callDelete(p.session.access))).toBe("ok")
          expect(await status(ai)).toBe("revoked")
          expect((await row(c(), `select 1 from foulad_audit_log where capability = 'ai.connections.revoke_on_access_change' and tenant_id = ?`, [tid])).length).toBeGreaterThanOrEqual(1)
          expect((await row(c(), `select 1 from foulad_app_notification where user_id = ? and title = 'AI connections disconnected'`, [co])).length).toBeGreaterThanOrEqual(1)
          expect(await row(c(), `select 1 from foulad_audit_log where capability = 'me.account.delete' and actor_id = ?`, [p.u])).toHaveLength(1)
        })

        it("a retry of an already deleted account still revokes a connection it authorized (found from the connection, not the memberships)", async () => {
          const { tid, p } = await world()
          const { actor, sessionId } = await appActor(c(), `Bearer ${p.session.access}`, { allowDeleted: true })
          expect(await outcome(deleteMyAccount(c(), actor as any, sessionId, "DELETE"))).toBe("ok")
          const late = await mkAi(tid, p.u)
          expect(await outcome(deleteMyAccount(c(), actor as any, sessionId, "DELETE"))).toBe("ok")
          expect(await status(late)).toBe("revoked")
          expect(await row(c(), `select 1 from foulad_audit_log where capability = 'me.account.delete' and actor_id = ?`, [p.u])).toHaveLength(1)
        })

        it("a connection the person created and authorized is revoked with the account", async () => {
          const { tid, p } = await world()
          const ai = await mkAi(tid, p.u)
          expect(await outcome(callDelete(p.session.access))).toBe("ok")
          expect(await status(ai)).toBe("revoked")
        })
      })

      describe("N2: a deleted-marked account is refused everywhere while the erasure runs", () => {
        async function midDeletion() {
          const w = await world()
          const spy = jest.spyOn(c().resolve(Modules.USER), "updateUsers").mockRejectedValue(new Error("injected failure"))
          try { expect(await outcome(callDelete(w.p.session.access))).not.toBe("ok") } finally { spy.mockRestore() }
          const [m] = await row(c(), `select metadata from "user" where id = ?`, [w.p.u])
          expect(m.metadata.sedra_deleted_at).toBeTruthy()
          return w
        }

        it("the same session can no longer use the app or refresh, and a session issued in the window is refused", async () => {
          const { p } = await midDeletion()
          const me = await api.get("/sedra/app/me", H(p.session.access))
          expect(me.status).toBe(401)
          expect(JSON.stringify(me.data)).toContain("account_deleted")
          await expect(refreshSession(c(), p.session.refresh)).rejects.toMatchObject({ status: 401 })
          // A session issued during the window (a sign-in that raced the marker) is refused by the same check.
          const late: any = await issueSession(c(), p.u, "email")
          await expect(appActor(c(), `Bearer ${late.access_token}`)).rejects.toMatchObject({ status: 401 })
        })

        it("a profile update with the same session answers 401 and does not re-create the phone or the display name", async () => {
          const { p } = await midDeletion()
          const r = await api.patch("/sedra/app/me/profile", { phone: "+97311112222", display_name: "Back Again" }, H(p.session.access))
          expect(r.status).toBe(401)
          const [u] = await row(c(), `select metadata from "user" where id = ?`, [p.u])
          expect(JSON.stringify(u.metadata)).not.toContain("+97311112222")
          expect(JSON.stringify(u.metadata)).not.toContain("Back Again")
        })

        it("an invitation cannot give the person a seat (new member or existing member), and the retry removes nothing it should keep", async () => {
          const { p, tid } = await midDeletion()
          const other = (await tenants().createTenants({ handle: `hardb${run}${++seq}`, name: "Other" })).id as string
          const inv = (tid2: string, role: string) => (c().resolve(APP_ACCESS_MODULE) as any).createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), tenant_id: tid2, role, status: "pending", expires_at: new Date(Date.now() + 1e9), invited_by: p.u })
          await expect(acceptInvitation(c(), await inv(other, "owner"), p.u)).rejects.toMatchObject({ status: 401 })
          await expect(acceptInvitation(c(), await inv(tid, "manager"), p.u)).rejects.toMatchObject({ status: 401 })
          expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and actor_id = ? and deleted_at is null`, [other, p.u])).toHaveLength(0)
          // The retry completes the deletion.
          expect(await outcome(callDelete(p.session.access))).toBe("ok")
          expect(await row(c(), `select 1 from foulad_tenant_member where actor_id = ? and deleted_at is null`, [p.u])).toHaveLength(0)
        })

        it("the final sweep removes a seat that slipped in while the erasure ran (a request already past the check)", async () => {
          const { p } = await world()
          const other = (await tenants().createTenants({ handle: `hardc${run}${++seq}`, name: "Other" })).id as string
          const access = c().resolve(APP_ACCESS_MODULE)
          const real = access.updateAppSessions.bind(access)
          // The seat is written (directly, as an in-flight request that passed the check before the marker would) just before the sessions end.
          const spy = jest.spyOn(access, "updateAppSessions").mockImplementationOnce(async (...a: any[]) => {
            await tenants().createTenantMembers({ tenant_id: other, actor_type: "user", actor_id: p.u, role: "owner" })
            return real(...a)
          })
          try { expect(await outcome(callDelete(p.session.access))).toBe("ok") } finally { spy.mockRestore() }
          expect(await row(c(), `select 1 from foulad_tenant_member where actor_id = ? and deleted_at is null`, [p.u])).toHaveLength(0)
        })
      })

      describe("N3: a retry after the recent-sign-in window", () => {
        it("completes and revokes the session when the first call failed late and the session is older than 10 minutes", async () => {
          const { p } = await world()
          const access = c().resolve(APP_ACCESS_MODULE)
          const spy = jest.spyOn(access, "deleteAppIdentities").mockRejectedValueOnce(new Error("injected failure"))
          try { expect(await outcome(callDelete(p.session.access))).not.toBe("ok") } finally { spy.mockRestore() }
          await row(c(), `update foulad_app_session set created_at = now() - interval '30 minutes' where user_id = ?`, [p.u])
          expect(await outcome(callDelete(p.session.access))).toBe("ok")
          expect(await row(c(), `select 1 from foulad_app_session where user_id = ? and revoked_at is null`, [p.u])).toHaveLength(0)
          expect(await row(c(), `select 1 from foulad_app_identity where user_id = ?`, [p.u])).toHaveLength(0)
        })

        it("a person who has NOT started deleting still needs a recent sign-in", async () => {
          const { p } = await world()
          await row(c(), `update foulad_app_session set created_at = now() - interval '30 minutes' where user_id = ?`, [p.u])
          expect(await outcome(callDelete(p.session.access))).toMatch(/^401:|^403:|recent/)
          const [m] = await row(c(), `select metadata from "user" where id = ?`, [p.u])
          expect(m.metadata.sedra_deleted_at).toBeUndefined()
        })
      })

      describe("N4: parallel deletions", () => {
        it("10 parallel calls on one session: every answer is 200 or a retryable 409, exactly one audit row, the account is fully deleted", async () => {
          const { p, tid, co } = await world()
          const res = await Promise.all(Array.from({ length: 10 }, () => outcome(callDelete(p.session.access))))
          for (const r of res) expect(r === "ok" || r.startsWith("409:")).toBe(true)
          expect(res.filter((r) => r === "ok").length).toBeGreaterThanOrEqual(1)
          // Finish whatever a refused call left (the same session retries).
          if (res.some((r) => r !== "ok")) expect(await outcome(callDelete(p.session.access))).toBe("ok")
          expect(await row(c(), `select 1 from foulad_audit_log where capability = 'me.account.delete' and actor_id = ?`, [p.u])).toHaveLength(1)
          expect(await row(c(), `select 1 from foulad_app_session where user_id = ? and revoked_at is null`, [p.u])).toHaveLength(0)
          expect((await tenants().listTenantMembers({ tenant_id: tid }, { take: 50 })).map((m: any) => m.actor_id)).toEqual([co])
        })

        it("the audit row and the marker commit together: a failing audit write leaves no marker and the retry succeeds", async () => {
          const { p } = await world()
          // A real database failure: a trigger refuses the audit insert for this person only.
          await row(c(), `create or replace function public.zq_refuse_audit() returns trigger language plpgsql as $$ begin if new.capability = 'me.account.delete' and new.actor_id = '${p.u}' then raise exception 'injected audit failure'; end if; return new; end $$`)
          await row(c(), `create trigger zq_refuse_audit before insert on foulad_audit_log for each row execute function public.zq_refuse_audit()`)
          try { expect(await outcome(callDelete(p.session.access))).not.toBe("ok") } finally { await row(c(), `drop trigger zq_refuse_audit on foulad_audit_log`) }
          const [m] = await row(c(), `select metadata from "user" where id = ?`, [p.u])
          expect(m.metadata.sedra_deleted_at).toBeUndefined()
          expect(await outcome(callDelete(p.session.access))).toBe("ok")
          expect(await row(c(), `select 1 from foulad_audit_log where capability = 'me.account.delete' and actor_id = ?`, [p.u])).toHaveLength(1)
        })
      })
    })
  },
})
