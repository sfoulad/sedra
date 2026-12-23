import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import crypto from "crypto"
import { appActor, issueSession } from "../../src/lib/foulad/app-auth"
import { deleteMyAccount } from "../../src/lib/foulad/profile"
import { withTenantOwnerLock } from "../../src/lib/foulad/tenant-owner-lock"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ONBOARDING_MODULE } from "../../src/modules/onboarding"
import { HELPDESK_MODULE } from "../../src/modules/helpdesk"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { fingerprint, KEPT_TABLES, mkUser, row, seedPerson, sweep } from "./fixtures/deletion-seed"

jest.setTimeout(900 * 1000)

/**
 * Account deletion is resumable, holds the owner lock only for the owner check and the membership removal, fails closed on
 * the public avatar object, redacts the replay cache and revokes AI connections (review of #440, F1 F2 F3 F5 F6).
 * A step that fails once answers an error; the same session calls again and the deletion completes exactly once.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("account deletion: resume, lock scope, avatar, replay cache, AI connections", () => {
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0
      const c = () => getContainer() as any
      const tenants = () => c().resolve(TENANT_MODULE) as any
      async function world() {
        const tid = (await tenants().createTenants({ handle: `res${run}${++seq}`, name: "Resume" })).id as string
        const co = await mkUser(c(), `co-${run}-${++seq}@racemail.io`)
        await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: co, role: "owner" })
        return { tid, co }
      }
      const callDelete = async (token: string) => {
        const { actor, sessionId } = await appActor(c(), `Bearer ${token}`, { allowDeleted: true })
        return deleteMyAccount(c(), actor as any, sessionId, "DELETE")
      }
      const outcome = (p: Promise<any>) => p.then(() => "ok", (e: any) => `${e.status ?? "err"}:${e.details?.reason ?? e.message}`)

      const steps: [string, () => any, string][] = [
        ["notifications", () => c().resolve(APP_ACCESS_MODULE), "deleteAppNotifications"],
        ["usernames", () => c().resolve(APP_ACCESS_MODULE), "deleteUsernames"],
        ["phone verifications", () => c().resolve(ONBOARDING_MODULE), "deletePhoneVerifications"],
        ["helpdesk read state", () => c().resolve(HELPDESK_MODULE), "deleteHelpdeskReadStates"],
        ["theme favourites", () => c().resolve(WEBSITE_MODULE), "deleteThemeFavourites"],
        ["invitations", () => c().resolve(APP_ACCESS_MODULE), "updateInvitations"],
        ["vendor applications", () => c().resolve(APP_ACCESS_MODULE), "updateVendorApplications"],
        ["onboarding applications", () => c().resolve(ONBOARDING_MODULE), "updateOnboardingApplications"],
        ["registration invitations", () => c().resolve(ONBOARDING_MODULE), "updateRegistrationInvitations"],
        ["helpdesk sender names", () => c().resolve(HELPDESK_MODULE), "updateHelpdeskMessages"],
        ["shopping account unlink", () => c().resolve(Modules.CUSTOMER), "updateCustomers"],
        ["user row", () => c().resolve(Modules.USER), "updateUsers"],
        ["medusa sign-in identities", () => c().resolve(Modules.AUTH), "deleteAuthIdentities"],
        ["sign-in identities", () => c().resolve(APP_ACCESS_MODULE), "deleteAppIdentities"],
        ["sessions", () => c().resolve(APP_ACCESS_MODULE), "updateAppSessions"],
      ]

      it.each(steps)("a failure in %s answers an error, the retry on the same session completes, and nothing is done twice", async (_label, svc, method) => {
        const { tid, co } = await world()
        const marker = `zqres${run}${++seq}`
        const p = await seedPerson(c(), { tid, coOwner: co, marker, other: `zqoth${run}${seq}` })
        const before = Object.fromEntries(await Promise.all(p.tracked.map(async ([t, ids]) => [t, await fingerprint(c(), t, ids)])))
        const spy = jest.spyOn(svc(), method).mockRejectedValueOnce(new Error("injected failure"))
        try { expect(await outcome(callDelete(p.session.access))).not.toBe("ok") } finally { spy.mockRestore() }
        // The caller can still sign in (that is what makes the retry possible) or the deletion already reached its last step.
        expect(await outcome(callDelete(p.session.access))).toBe("ok")
        const hits = await sweep(c(), marker)
        expect(Object.keys(hits).filter((t) => !KEPT_TABLES.has(t))).toEqual([])
        const [after] = await row(c(), `select email, first_name, last_name, avatar_url, metadata from "user" where id = ?`, [p.u])
        expect(after.email).toMatch(/^deleted\.[0-9a-f]+@users\.sedra\.invalid$/)
        expect([after.first_name, after.last_name, after.avatar_url]).toEqual([null, null, null])
        expect(Object.keys(after.metadata ?? {}).sort()).toEqual(["sedra_deleted_at"])
        expect(await row(c(), `select 1 from foulad_app_session where user_id = ? and revoked_at is null`, [p.u])).toHaveLength(0)
        expect(await row(c(), `select 1 from foulad_app_identity where user_id = ?`, [p.u])).toHaveLength(0)
        expect(await row(c(), `select 1 from foulad_tenant_member where actor_id = ? and deleted_at is null`, [p.u])).toHaveLength(0)
        // Exactly one deletion audit row, and the kept financial and audit rows are untouched.
        expect(await row(c(), `select 1 from foulad_audit_log where capability = 'me.account.delete' and actor_id = ?`, [p.u])).toHaveLength(1)
        for (const [t, ids] of p.tracked) expect([t, await fingerprint(c(), t, ids)]).toEqual([t, before[t]])
        // The co-owner and the business are untouched.
        expect((await tenants().listTenantMembers({ tenant_id: tid }, { take: 50 })).map((m: any) => m.actor_id)).toEqual([co])
      })

      it("the replay cache of the person is redacted under the production key `user:<id>`; the row stays and others are untouched", async () => {
        const { tid, co } = await world()
        const marker = `zqidem${run}${++seq}`
        const p = await seedPerson(c(), { tid, coOwner: co, marker, other: `zqoth${run}${seq}` })
        const gov = c().resolve(AGENT_GOVERNANCE_MODULE)
        const otherRec = await gov.createIdempotencyRecords({ actor_id: `user:${co}`, key: `k${marker}`, capability: "me.profile.update", request_hash: "h", response: { keep: marker + "other" } })
        const [mine] = await row(c(), `select id, actor_id, key, capability, request_hash from foulad_idempotency_record where actor_id = ?`, [`user:${p.u}`])
        expect(await outcome(callDelete(p.session.access))).toBe("ok")
        const [after] = await row(c(), `select id, actor_id, key, capability, request_hash, response from foulad_idempotency_record where id = ?`, [mine.id])
        expect({ id: after.id, actor_id: after.actor_id, key: after.key, capability: after.capability, request_hash: after.request_hash }).toEqual(mine)
        expect(JSON.stringify(after.response)).not.toContain(marker)
        expect(after.response).toEqual({ redacted: true, reason: "account_deleted" })
        const [kept] = await row(c(), `select response from foulad_idempotency_record where id = ?`, [otherRec.id])
        expect(JSON.stringify(kept.response)).toContain(marker)
      })

      it("no notification or other network call runs under the owner lock; connections the person authorized are revoked, integration credentials stay", async () => {
        const { tid, co } = await world()
        const marker = `zqai${run}${++seq}`
        const p = await seedPerson(c(), { tid, coOwner: co, marker, other: `zqoth${run}${seq}` })
        const mkClient = async (kind: string, scopes: any) => {
          const cl = await tenants().createApiClients({ name: `${kind} ${marker}`, kind, key_prefix: crypto.randomBytes(8).toString("hex"), key_hash: "h", scopes, status: "active", created_by: p.u })
          await tenants().createTenantMembers({ tenant_id: tid, actor_type: "api_client", actor_id: cl.id, role: "operator" })
          return cl.id as string
        }
        const ai = await mkClient("ai_assistant", { scopes: [], connected: { authorized_by: p.u, access: "assistant" } })
        const integration = await mkClient("integration", { scopes: [] })
        const inbox = c().resolve(APP_ACCESS_MODULE)
        let release!: () => void
        const gate = new Promise<void>((r) => { release = r })
        let notified: () => void = () => undefined
        const reached = new Promise<void>((r) => { notified = r })
        // notifyUsers writes the inbox rows of the remaining owners first: blocking that write stands in for a slow notification.
        const realCreate = inbox.createAppNotifications.bind(inbox)
        const spy = jest.spyOn(inbox, "createAppNotifications").mockImplementation(async (...a: any[]) => { notified(); await gate; return realCreate(...a) })
        try {
          const done = outcome(callDelete(p.session.access))
          await Promise.race([reached, new Promise((_r, rej) => setTimeout(() => rej(new Error("notification was never sent")), 20_000))])
          // The notification is blocked right now. The lock of this business must be free.
          const got = await Promise.race([withTenantOwnerLock(c(), [tid], async () => "lock-free"), new Promise((r) => setTimeout(() => r("lock-held"), 2500))])
          expect(got).toBe("lock-free")
          release()
          expect(await done).toBe("ok")
        } finally { release(); spy.mockRestore() }
        const [aiRow] = await tenants().listApiClients({ id: ai }, { take: 1 })
        const [intRow] = await tenants().listApiClients({ id: integration }, { take: 1 })
        expect(aiRow.status).toBe("revoked")
        // Integration and gateway credentials belong to the business (as when a member is removed): they stay active until an owner revokes them.
        expect(intRow.status).toBe("active")
      })

      it("a lock that is not obtained in time is a retryable 409 account_change_in_progress and nothing changes; afterwards the deletion succeeds", async () => {
        const { tid, co } = await world()
        const marker = `zqlock${run}${++seq}`
        const p = await seedPerson(c(), { tid, coOwner: co, marker, other: `zqoth${run}${seq}` })
        let during = ""
        await withTenantOwnerLock(c(), [tid], async () => { during = await outcome(callDelete(p.session.access)) })
        expect(during).toBe("409:account_change_in_progress")
        expect((await tenants().listTenantMembers({ tenant_id: tid }, { take: 50 })).map((m: any) => m.actor_id).sort()).toEqual([co, p.u].sort())
        const [still] = await row(c(), `select email from "user" where id = ?`, [p.u])
        expect(still.email).toBe(p.email)
        expect(await outcome(callDelete(p.session.access))).toBe("ok")
      })

      it("the public avatar object is deleted before the account is anonymised: a failed delete stops the deletion and the retry completes it", async () => {
        const prev = { u: process.env.MEDIA_INGEST_URL, t: process.env.MEDIA_INGEST_TOKEN, p: process.env.MEDIA_PUBLIC_URL }
        process.env.MEDIA_INGEST_URL = "http://ingest.invalid"
        process.env.MEDIA_INGEST_TOKEN = "t".repeat(40)
        process.env.MEDIA_PUBLIC_URL = "https://media.test"
        const realFetch = global.fetch
        const calls: string[] = []
        let fail = true
        global.fetch = (async (url: any, init: any) => {
          if (new URL(String(url)).host === "ingest.invalid") { calls.push(`${init?.method} ${url}`); return fail ? ({ ok: false, status: 503 } as any) : ({ ok: true, status: 200 } as any) }
          return realFetch(url, init)
        }) as any
        try {
          const { tid, co } = await world()
          const marker = `zqav${run}${++seq}`
          const p = await seedPerson(c(), { tid, coOwner: co, marker, other: `zqoth${run}${seq}`, avatar: `https://media.test/media/avatars/${marker}.png` })
          expect(await outcome(callDelete(p.session.access))).toBe("409:avatar_delete_failed")
          const [mid] = await row(c(), `select email, avatar_url from "user" where id = ?`, [p.u])
          expect(mid.avatar_url).toContain(marker)
          fail = false
          expect(await outcome(callDelete(p.session.access))).toBe("ok")
          expect(calls.filter((x) => x.startsWith("DELETE"))).toHaveLength(2)
          const [after] = await row(c(), `select avatar_url from "user" where id = ?`, [p.u])
          expect(after.avatar_url).toBeNull()
        } finally {
          global.fetch = realFetch
          for (const [k, v] of [["MEDIA_INGEST_URL", prev.u], ["MEDIA_INGEST_TOKEN", prev.t], ["MEDIA_PUBLIC_URL", prev.p]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
        }
      })
    })
  },
})
void issueSession
