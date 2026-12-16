import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { forgetNoPendingInvitations, issueSession, PROVEN_EMAIL_AT_KEY, userForIdentity } from "../../src/lib/foulad/app-auth"
import { generateInviteCode } from "../../src/lib/foulad/invites"
import { kvDel, kvGet, kvSet, withLock } from "../../src/lib/foulad/onboarding/kv"
import { QA_SESSION_PROVIDER } from "../../src/lib/foulad/qa-auth"
import { PROVEN_EMAIL_KEY } from "../../src/lib/foulad/identity-policy"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(240 * 1000)

/**
 * A person who is already signed in picks up a team invitation addressed to their PROVEN email on their next /me or
 * session refresh, without signing out, when a proving sign-in is recent (7 days). Unproven, placeholder and
 * old-proof emails never accept, expired invitations are not accepted, an existing member is left alone, other emails
 * are ignored, QA and developer sessions never accept on this path, one invitation per business, concurrent calls
 * accept once, and each acceptance is audited once.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Email-bound invitations on refresh and /me", () => {
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      let shop: any
      let n = 0
      const svc = (k: string): any => getContainer().resolve(k)

      const DAY = 864e5
      /**
       * A signed-in person. proof "recent": the proven marker and an email-code sign-in row for the address used
       * today (a row the policy says proves it); "old": the same row last used 10 days ago; "none": an unproven Apple
       * row and no marker (an address "created by a sign-in").
       */
      async function signedIn(email: string, proof: "recent" | "old" | "none", sessionProvider = "google") {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email, ...(proof !== "none" ? { metadata: { [PROVEN_EMAIL_KEY]: email.toLowerCase() } } : {}) }] } as any })
        const id = result[0].id as string
        const proven = proof !== "none"
        const row = await svc(APP_ACCESS_MODULE).createAppIdentities({ provider: proven ? "email" : "apple", subject: proven ? email.toLowerCase() : `sub-${++n}`, email: email.toLowerCase(), email_verified: proven, is_private_relay: false, user_id: id, last_login_at: new Date(Date.now() - (proof === "old" ? 10 * DAY : 0)) })
        const s = await issueSession(getContainer(), id, sessionProvider, "test")
        return { id, row, ...s }
      }
      const setMeta = async (userId: string, patch: Record<string, unknown>) => {
        const users = svc(Modules.USER)
        const [u] = await users.listUsers({ id: userId }, { take: 1 })
        await users.updateUsers({ id: userId, metadata: { ...(u.metadata ?? {}), ...patch } })
      }
      /** Removes the test-identity flag that QA and developer sessions set, so only the session guard is left. */
      async function unflag(userId: string) {
        const users = svc(Modules.USER)
        const [u] = await users.listUsers({ id: userId }, { take: 1 })
        const { sedra_qa_identity: _f, ...rest } = u.metadata ?? {}
        await users.updateUsers({ id: userId, metadata: { ...rest, sedra_qa_identity: false } })
      }
      /** Refresh accepts in the background: wait (bounded) for an invitation to reach a status. */
      async function eventually(id: string, status: string) {
        for (let i = 0; i < 50; i++) { if ((await invitation(id)).status === status) return true; await new Promise((r) => setTimeout(r, 100)) }
        return false
      }
      const refresh = (token: string) => api.post("/sedra/app/auth/refresh", { refresh_token: token }, { validateStatus: () => true })
      /** Like team.invitations.create: the row, then the invitee's cached "none" is cleared. */
      async function invite(email: string, o: { tenant?: string; role?: string; expiresInMs?: number } = {}) {
        const { hash } = generateInviteCode()
        const inv = await svc(APP_ACCESS_MODULE).createInvitations({
          code_hash: hash, email, tenant_id: o.tenant ?? shop.id, vendor_id: null, role: o.role ?? "manager",
          expires_at: new Date(Date.now() + (o.expiresInMs ?? 7 * 864e5)), invited_by: "user_inviter",
        })
        await forgetNoPendingInvitations(getContainer(), email)
        return inv
      }
      const invitation = async (id: string) => (await svc(APP_ACCESS_MODULE).listInvitations({ id }, { take: 1 }))[0]
      const memberships = (userId: string) => svc(TENANT_MODULE).listTenantMembers({ actor_type: "user", actor_id: userId }, { take: 50 })
      const acceptAudits = (userId: string) => svc(AGENT_GOVERNANCE_MODULE).listAuditLogs({ actor_id: userId, capability: "team.invitations.accept" }, { take: 50 })

      beforeEach(async () => {
        shop = (await provisionTenant(getContainer(), { handle: `shop${++n}`, name: "Gulf Shop" })).tenant
      })

      it("a proven email: accepted on /me, and the business is in the same response (audited once)", async () => {
        const me = await signedIn("Nora@Shop.bh", "recent")
        // Before the invitation exists: nothing to accept (and the "none" result is cached).
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        const inv = await invite("nora@shop.bh")
        const r = await api.get("/sedra/app/me", H(me.access_token))
        expect(r.status).toBe(200)
        expect(r.data.businesses.map((b: any) => [b.tenant_id, b.role])).toEqual([[shop.id, "manager"]])
        expect(r.data.routing.pending_invitations).toEqual([])
        expect(await invitation(inv.id)).toMatchObject({ status: "accepted", accepted_by: me.id })
        const audits = await acceptAudits(me.id)
        expect(audits).toHaveLength(1)
        expect(audits[0]).toMatchObject({ tenant_id: shop.id, status: "success" })
        expect(audits[0].input_redacted).toMatchObject({ invitation_id: inv.id, via: "me" })
        // Idempotent: another /me changes nothing.
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toHaveLength(1)
        expect(await memberships(me.id)).toHaveLength(1)
        expect(await acceptAudits(me.id)).toHaveLength(1)
      })

      it("a proven email: accepted on session refresh (in the background, the refresh is not held up)", async () => {
        const me = await signedIn("omar@shop.bh", "recent")
        const inv = await invite("OMAR@shop.bh".toLowerCase())
        const r = await refresh(me.refresh_token)
        expect(r.status).toBe(200)
        expect(r.data.access_token).toBeTruthy()
        expect(await eventually(inv.id, "accepted")).toBe(true)
        expect(await invitation(inv.id)).toMatchObject({ status: "accepted", accepted_by: me.id })
        expect((await memberships(me.id)).map((m: any) => m.tenant_id)).toEqual([shop.id])
        // The background acceptance writes its audit row after the invitation update: wait for it too.
        let audits: any[] = []
        for (let i = 0; i < 50 && !audits.length; i++) { audits = await acceptAudits(me.id); if (!audits.length) await new Promise((r) => setTimeout(r, 100)) }
        const [a] = audits
        expect(a.input_redacted).toMatchObject({ invitation_id: inv.id, via: "session_refresh" })
        const after = await api.get("/sedra/app/me", H(r.data.access_token))
        expect(after.data.businesses.map((b: any) => b.tenant_id)).toEqual([shop.id])
      })

      it("an unproven email is never accepted (neither on /me nor on refresh)", async () => {
        const me = await signedIn("victim@company.com", "none")
        const inv = await invite("victim@company.com")
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        await kvDel(getContainer(), `sedra:invites:none:${me.id}`) // so refresh really re-checks
        expect((await refresh(me.refresh_token)).status).toBe(200)
        expect(await eventually(inv.id, "accepted")).toBe(false)
        expect(await memberships(me.id)).toEqual([])
      })

      it("an old proof (proving sign-in more than 7 days ago) is not accepted; a recent one is", async () => {
        const me = await signedIn("hana@shop.bh", "old")
        const inv = await invite("hana@shop.bh")
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        await kvDel(getContainer(), `sedra:invites:none:${me.id}`)
        expect((await refresh(me.refresh_token)).status).toBe(200)
        expect(await eventually(inv.id, "accepted")).toBe(false)
        expect(await memberships(me.id)).toEqual([])
        // A proving sign-in today (what userForIdentity records) makes it acceptable.
        await svc(APP_ACCESS_MODULE).updateAppIdentities({ id: me.row.id, last_login_at: new Date() })
        await kvDel(getContainer(), `sedra:invites:none:${me.id}`)
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses.map((b: any) => b.tenant_id)).toEqual([shop.id])
        expect((await invitation(inv.id)).status).toBe("accepted")
      })

      it("a recent Apple row flagged verified on a third-party domain (a stale pre-policy flag) does NOT count", async () => {
        const me = await signedIn("rana@shop.bh", "old")
        // Pre-ADR-0017 row: email_verified=true for a non-Apple domain; later Apple sign-ins omit the email, so the
        // flag stays while last_login_at moves. The policy (identityRowProves) says Apple proves only relay/Apple domains.
        await svc(APP_ACCESS_MODULE).createAppIdentities({ provider: "apple", subject: `sub-${++n}`, email: "rana@shop.bh", email_verified: true, is_private_relay: false, user_id: me.id, last_login_at: new Date() })
        const inv = await invite("rana@shop.bh")
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        await kvDel(getContainer(), `sedra:invites:none:${me.id}`)
        expect((await refresh(me.refresh_token)).status).toBe(200)
        expect(await eventually(inv.id, "accepted")).toBe(false)
        expect(await memberships(me.id)).toEqual([])
      })

      it("Google Workspace: a recent row alone does not count (hd is not stored); a recent proof time from a proven sign-in does", async () => {
        const me = await signedIn("ali@shop.bh", "old")
        await svc(APP_ACCESS_MODULE).createAppIdentities({ provider: "google", subject: `sub-${++n}`, email: "ali@shop.bh", email_verified: true, is_private_relay: false, user_id: me.id, last_login_at: new Date() })
        const inv = await invite("ali@shop.bh")
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        // A proof time 10 days old does not count either ...
        await setMeta(me.id, { [PROVEN_EMAIL_AT_KEY]: new Date(Date.now() - 10 * DAY).toISOString() })
        await kvDel(getContainer(), `sedra:invites:none:${me.id}`)
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        // ... a recent one (what markEmailProven writes at a sign-in that passed the hd check) does.
        await setMeta(me.id, { [PROVEN_EMAIL_AT_KEY]: new Date().toISOString() })
        await kvDel(getContainer(), `sedra:invites:none:${me.id}`)
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses.map((b: any) => b.tenant_id)).toEqual([shop.id])
        expect((await invitation(inv.id)).status).toBe("accepted")
      })

      it("a proven sign-in records the proof time; an unproven one does not", async () => {
        const email = `pt${++n}@gmail.com`
        const id = await userForIdentity(getContainer(), { provider: "google", subject: `g-${n}`, email, emailVerified: true, emailAuthoritative: true, privateRelay: false } as any)
        const [u] = await svc(Modules.USER).listUsers({ id }, { take: 1 })
        expect(u.metadata?.[PROVEN_EMAIL_KEY]).toBe(email)
        expect(Date.now() - Date.parse(u.metadata?.[PROVEN_EMAIL_AT_KEY])).toBeLessThan(60_000)
        const other = await userForIdentity(getContainer(), { provider: "google", subject: `g-${++n}`, email: `x${n}@shop.bh`, emailVerified: true, emailAuthoritative: false, privateRelay: false } as any)
        const [o] = await svc(Modules.USER).listUsers({ id: other }, { take: 1 })
        expect(o.metadata?.[PROVEN_EMAIL_AT_KEY]).toBeUndefined()
      })

      it("a recent sign-in that did NOT prove the address (unverified row) does not count", async () => {
        const me = await signedIn("lina@shop.bh", "old")
        await svc(APP_ACCESS_MODULE).createAppIdentities({ provider: "apple", subject: `sub-${++n}`, email: "lina@shop.bh", email_verified: false, is_private_relay: false, user_id: me.id, last_login_at: new Date() })
        const inv = await invite("lina@shop.bh")
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        expect((await invitation(inv.id)).status).toBe("pending")
      })

      it("a placeholder (@users.sedra.invalid) email is never accepted", async () => {
        const email = `apple.${Date.now()}@users.sedra.invalid`
        const me = await signedIn(email, "recent")
        const inv = await invite(email)
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        expect((await invitation(inv.id)).status).toBe("pending")
      })

      it("an expired invitation is not accepted", async () => {
        const me = await signedIn("late@shop.bh", "recent")
        const inv = await invite("late@shop.bh", { expiresInMs: -60_000 })
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        expect((await invitation(inv.id)).status).not.toBe("accepted")
        expect(await memberships(me.id)).toEqual([])
      })

      it("an existing member is a no-op (role unchanged, invitation untouched)", async () => {
        const me = await signedIn("owner@shop.bh", "recent")
        await svc(TENANT_MODULE).createTenantMembers({ tenant_id: shop.id, actor_type: "user", actor_id: me.id, role: "owner" })
        const inv = await invite("owner@shop.bh", { role: "viewer" })
        const r = await api.get("/sedra/app/me", H(me.access_token))
        expect(r.data.businesses.map((b: any) => [b.tenant_id, b.role])).toEqual([[shop.id, "owner"]])
        expect((await invitation(inv.id)).status).toBe("pending")
        expect(await acceptAudits(me.id)).toEqual([])
      })

      it("an invitation for a different email is ignored", async () => {
        const me = await signedIn("sara@shop.bh", "recent")
        const inv = await invite("sara.other@shop.bh")
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        expect((await invitation(inv.id)).status).toBe("pending")
      })

      it("a QA session never accepts on this path (QA scope)", async () => {
        const me = await signedIn("qa-sedra-it@example.com", "recent", QA_SESSION_PROVIDER)
        const inv = await invite("qa-sedra-it@example.com")
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        expect((await refresh(me.refresh_token)).status).toBe(200)
        expect(await eventually(inv.id, "accepted")).toBe(false)
        expect(await memberships(me.id)).toEqual([])
      })

      it("the session guard alone (QA session, developer session; test-identity flag removed) prevents acceptance", async () => {
        const qa = await signedIn("qa-guard@shop.bh", "recent", QA_SESSION_PROVIDER)
        await unflag(qa.id)
        const qaInv = await invite("qa-guard@shop.bh")
        expect((await api.get("/sedra/app/me", H(qa.access_token))).data.businesses).toEqual([])
        expect((await refresh(qa.refresh_token)).status).toBe(200)
        expect(await eventually(qaInv.id, "accepted")).toBe(false)
        const dev = await signedIn("dev-guard@shop.bh", "recent", "dev")
        await unflag(dev.id)
        const devInv = await invite("dev-guard@shop.bh")
        expect((await refresh(dev.refresh_token)).status).toBe(200)
        expect(await eventually(devInv.id, "accepted")).toBe(false)
        expect([...(await memberships(qa.id)), ...(await memberships(dev.id))]).toEqual([])
        // Control: the same person on an ordinary session accepts (so the flag was really gone).
        const ordinary = await issueSession(getContainer(), qa.id, "google", "test")
        expect((await api.get("/sedra/app/me", H(ordinary.access_token))).data.businesses.map((b: any) => b.tenant_id)).toEqual([shop.id])
      })

      it("two invitations to one business: the most recent is accepted, the other stays pending", async () => {
        const me = await signedIn("dup@shop.bh", "recent")
        const older = await invite("dup@shop.bh", { role: "viewer" })
        await new Promise((r) => setTimeout(r, 20))
        const newer = await invite("dup@shop.bh", { role: "manager" })
        const r = await api.get("/sedra/app/me", H(me.access_token))
        expect(r.data.businesses.map((b: any) => [b.tenant_id, b.role])).toEqual([[shop.id, "manager"]])
        expect((await invitation(newer.id)).status).toBe("accepted")
        expect((await invitation(older.id)).status).toBe("pending")
        expect(await acceptAudits(me.id)).toHaveLength(1)
        // A later call leaves the older one pending too (existing member: no-op, no role change).
        await kvDel(getContainer(), `sedra:invites:none:${me.id}`)
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses.map((b: any) => b.role)).toEqual(["manager"])
        expect((await invitation(older.id)).status).toBe("pending")
      })

      it("concurrent /me calls accept once", async () => {
        const me = await signedIn("race@shop.bh", "recent")
        const other = (await provisionTenant(getContainer(), { handle: `other${++n}`, name: "Other" })).tenant
        await invite("race@shop.bh")
        await invite("race@shop.bh", { tenant: other.id, role: "viewer" })
        const rs = await Promise.all(Array.from({ length: 6 }, () => api.get("/sedra/app/me", H(me.access_token))))
        expect(rs.every((r) => r.status === 200)).toBe(true)
        // Every response that ran after the acceptance shows both businesses; at least one does.
        expect(rs.some((r) => r.data.businesses.length === 2)).toBe(true)
        const ms = await memberships(me.id)
        expect(ms.map((m: any) => m.tenant_id).sort()).toEqual([shop.id, other.id].sort())
        expect(await acceptAudits(me.id)).toHaveLength(2)
      })

      it("a cached 'none' holds without a new invitation, and a new invitation clears it", async () => {
        const me = await signedIn("fresh@shop.bh", "recent")
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        // A row written without clearing the cache waits for the "none" marker (60 s) ...
        const { hash } = generateInviteCode()
        const quiet = await svc(APP_ACCESS_MODULE).createInvitations({ code_hash: hash, email: "fresh@shop.bh", tenant_id: shop.id, vendor_id: null, role: "viewer", expires_at: new Date(Date.now() + 864e5), invited_by: "user_inviter" })
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toEqual([])
        expect((await invitation(quiet.id)).status).toBe("pending")
        // ... and the invitation path clears it (email compared case-insensitively).
        await forgetNoPendingInvitations(getContainer(), "FRESH@shop.bh")
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toHaveLength(1)
      })

      it("a clear that races a running check waits for it, so a fresh invitation is never hidden", async () => {
        const me = await signedIn("racy@shop.bh", "recent")
        const key = `sedra:invites:none:${me.id}`
        let cleared: Promise<void> | undefined
        // Play a check that has read "no invitations" and is about to write its marker, holding the lock ...
        await withLock(getContainer(), `invites:auto:${me.id}`, async () => {
          // ... while an invitation is created and its clear starts: the clear must wait for the lock.
          const { hash } = generateInviteCode()
          await svc(APP_ACCESS_MODULE).createInvitations({ code_hash: hash, email: "racy@shop.bh", tenant_id: shop.id, vendor_id: null, role: "viewer", expires_at: new Date(Date.now() + 864e5), invited_by: "user_inviter" })
          cleared = forgetNoPendingInvitations(getContainer(), "racy@shop.bh")
          await new Promise((r) => setTimeout(r, 200))
          await kvSet(getContainer(), key, 1, 60)
        })
        await cleared
        expect(await kvGet(getContainer(), key)).toBeNull()
        expect((await api.get("/sedra/app/me", H(me.access_token))).data.businesses).toHaveLength(1)
      })
    })
  },
})
