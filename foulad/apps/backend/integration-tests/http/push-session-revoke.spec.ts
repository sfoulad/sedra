import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { pushDevicesFor } from "../../src/lib/foulad/push"
import disableLegacyPushDevicesScript from "../../src/migration-scripts/disable-legacy-push-devices"

jest.setTimeout(240 * 1000)

/**
 * Defect: a revoked session kept its APNs push token enabled, so a signed-out or revoked device still received private
 * merchant notifications. A push device is now bound to the session that registered it, and is unregistered (and
 * refused at send time) as soon as that session is revoked, by any path: sign-out, revoking one session, revoke-all,
 * an administrator's revoke, a phone-number change, refresh-token reuse or expiry. Test tokens only; APNs is never called.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("push tokens follow the session", () => {
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const tok = (n: number) => `${n.toString(16).padStart(2, "0")}`.repeat(32)
      let seq = 1
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      async function device(userId: string, deviceName = "iPhone") {
        const s: any = await issueSession(getContainer(), userId, "email", deviceName)
        const token = tok(seq++)
        const r = await api.post("/sedra/app/push/register", { token, environment: "sandbox" }, H(s.access_token))
        expect(r.status).toBe(200)
        return { token, access: s.access_token as string, sid: (JSON.parse(Buffer.from(s.access_token.split(".")[1], "base64url").toString()) as any).sid as string }
      }
      const enabled = async (token: string) => {
        const [d] = await (getContainer().resolve(APP_ACCESS_MODULE) as any).listPushDevices({ token }, { take: 1 })
        return d?.enabled === true
      }
      const eligible = async (userId: string) => (await pushDevicesFor(getContainer(), [userId])).map((d: any) => d.token)

      it("sign-out unregisters only that device's token", async () => {
        const u = await user("push-a@merchant.test")
        const a = await device(u, "iPhone A")
        const b = await device(u, "iPhone B")
        expect(await eligible(u)).toEqual(expect.arrayContaining([a.token, b.token]))
        expect((await api.post("/sedra/app/auth/logout", {}, H(a.access))).status).toBe(200)
        expect(await enabled(a.token)).toBe(false)
        expect(await enabled(b.token)).toBe(true)
        expect(await eligible(u)).toEqual([b.token])
      })

      it("revoking one session from another device unregisters that session's token", async () => {
        const u = await user("push-b@merchant.test")
        const a = await device(u)
        const b = await device(u)
        expect((await api.delete(`/sedra/app/me/sessions/${a.sid}`, H(b.access))).status).toBe(200)
        expect(await enabled(a.token)).toBe(false)
        expect(await enabled(b.token)).toBe(true)
      })

      it("revoke-all unregisters every other device and keeps the calling one by default; keep_current false drops it too", async () => {
        const u = await user("push-c@merchant.test")
        const a = await device(u)
        const b = await device(u)
        const c = await device(u)
        expect((await api.post("/sedra/app/me/sessions/revoke-all", {}, H(c.access))).status).toBe(200)
        expect(await enabled(a.token)).toBe(false)
        expect(await enabled(b.token)).toBe(false)
        expect(await enabled(c.token)).toBe(true)
        expect((await api.post("/sedra/app/me/sessions/revoke-all", { keep_current: false }, H(c.access))).status).toBe(200)
        expect(await enabled(c.token)).toBe(false)
        expect(await eligible(u)).toEqual([])
      })

      it("an administrator revoking a person's sessions (account recovery) unregisters all their devices", async () => {
        const u = await user("push-d@merchant.test")
        const admin = await user("push-admin@sedra.test")
        await (getContainer().resolve(TENANT_MODULE) as any).createPlatformAdmins([{ user_id: admin }])
        const a = await device(u)
        const b = await device(u)
        const adminTok = (await issueSession(getContainer(), admin, "email")).access_token
        expect((await api.post(`/sedra/app/admin/users/${u}/sessions/revoke`, {}, H(adminTok))).status).toBe(200)
        expect(await enabled(a.token)).toBe(false)
        expect(await enabled(b.token)).toBe(false)
      })

      it("send-time guard: a session revoked or expired by any other means is never a push target", async () => {
        const u = await user("push-e@merchant.test")
        const a = await device(u)
        const b = await device(u)
        const access: any = getContainer().resolve(APP_ACCESS_MODULE)
        await access.updateAppSessions({ id: a.sid, revoked_at: new Date() })
        await access.updateAppSessions({ id: b.sid, expires_at: new Date(Date.now() - 1000) })
        expect(await eligible(u)).toEqual([])
        expect(await enabled(a.token)).toBe(false)
        expect(await enabled(b.token)).toBe(false)
      })

      const legacy = async (userId: string, token: string) => {
        await (getContainer().resolve(APP_ACCESS_MODULE) as any).createPushDevices({ token, platform: "ios", user_id: userId, session_id: null, environment: "sandbox", enabled: true })
        return token
      }

      it("legacy rows with no session link are never a push target (fail closed) and are disabled by the send guard", async () => {
        const u = await user("push-g@merchant.test")
        const old = await legacy(u, tok(200))
        const a = await device(u)
        expect(await enabled(old)).toBe(true)
        expect(await eligible(u)).toEqual([a.token])
        expect(await enabled(old)).toBe(false)
      })

      it("the one-off script disables every enabled legacy row, leaves session-bound rows, is idempotent, and a re-register re-binds a legacy token", async () => {
        const u = await user("push-h@merchant.test")
        const u2 = await user("push-h2@merchant.test")
        const l1 = await legacy(u, tok(201))
        const l2 = await legacy(u2, tok(202))
        const a = await device(u)
        await disableLegacyPushDevicesScript({ container: getContainer() } as any)
        expect(await enabled(l1)).toBe(false)
        expect(await enabled(l2)).toBe(false)
        expect(await enabled(a.token)).toBe(true)
        await disableLegacyPushDevicesScript({ container: getContainer() } as any)
        expect(await enabled(a.token)).toBe(true)
        // The app re-registers on its next launch with a live session: the legacy token is bound and eligible again.
        const s2: any = await issueSession(getContainer(), u2, "email")
        expect((await api.post("/sedra/app/push/register", { token: l2, environment: "sandbox" }, H(s2.access_token))).status).toBe(200)
        expect(await enabled(l2)).toBe(true)
        expect(await eligible(u2)).toEqual([l2])
      })

      it("revoke-all with keep_current disables legacy rows too and keeps only the calling session's token", async () => {
        const u = await user("push-i@merchant.test")
        const old = await legacy(u, tok(203))
        const keep = await device(u)
        expect((await api.post("/sedra/app/me/sessions/revoke-all", { keep_current: true }, H(keep.access))).status).toBe(200)
        expect(await enabled(old)).toBe(false)
        expect(await enabled(keep.token)).toBe(true)
        expect(await eligible(u)).toEqual([keep.token])
      })

      it("the administrator's revoke surfaces a push unregister failure (audited, retryable); sessions are revoked and the retry finishes the tokens", async () => {
        const u = await user("push-j@merchant.test")
        const admin = await user("push-admin2@sedra.test")
        await (getContainer().resolve(TENANT_MODULE) as any).createPlatformAdmins([{ user_id: admin }])
        const a = await device(u)
        const adminTok = (await issueSession(getContainer(), admin, "email")).access_token
        const access: any = getContainer().resolve(APP_ACCESS_MODULE)
        const spy = jest.spyOn(access, "updatePushDevices").mockRejectedValueOnce(Object.assign(new Error(`update failed for token ${a.token}`), { code: "XX000" }))
        const r = await api.post(`/sedra/app/admin/users/${u}/sessions/revoke`, {}, H(adminTok))
        spy.mockRestore()
        expect(r.status).toBeGreaterThanOrEqual(500)
        expect(JSON.stringify(r.data)).toContain("session_cleanup_incomplete")
        expect(JSON.stringify(r.data)).not.toContain(a.token)
        expect(await enabled(a.token)).toBe(true)
        const r2 = await api.post(`/sedra/app/admin/users/${u}/sessions/revoke`, {}, H(adminTok))
        expect(r2.status).toBe(200)
        expect(await enabled(a.token)).toBe(false)
      })

      it("a token registered again by a new session on the same phone follows the new session and the new user", async () => {
        const u1 = await user("push-f1@merchant.test")
        const u2 = await user("push-f2@merchant.test")
        const a = await device(u1)
        await api.post("/sedra/app/auth/logout", {}, H(a.access))
        const s2: any = await issueSession(getContainer(), u2, "email")
        expect((await api.post("/sedra/app/push/register", { token: a.token, environment: "sandbox" }, H(s2.access_token))).status).toBe(200)
        expect(await eligible(u1)).toEqual([])
        expect(await eligible(u2)).toEqual([a.token])
      })
    })
  },
})
