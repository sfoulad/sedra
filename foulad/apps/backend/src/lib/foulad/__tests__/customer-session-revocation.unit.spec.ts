/**
 * Customer session revocation (owner decision 2026-12-03, R3): sign-out ends every session of that customer on the server, copied tokens
 * and custom-domain stores included. One per-customer "sessions valid after" marker (app_metadata.sedra_tokens_valid_after on the customer's
 * auth identities), enforced centrally (storeCustomerTokenGuard on /store/* and /sedra|foulad/customer/*), on refresh and on handoff.
 */
import jwt from "jsonwebtoken"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

jest.mock("../scope", () => ({ TenantScope: {} }))
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import middlewares from "../../../api/middlewares"
import { POST as revokeRoute } from "../../../api/foulad/customer/account/sessions/revoke/route"
import * as sedraAlias from "../../../api/sedra/customer/account/sessions/revoke/route"
import { assertCustomerTokenCurrent, assertHandoffCurrent, revokeCustomerSessions, TOKENS_VALID_AFTER, tokenSignedInAfterMarker } from "../customer-auth"
import { customerTokenRefresh } from "../customer-token-refresh"
import { isCustomerSignInPath, refuseCustomerCookieSession, storeCustomerTokenGuard } from "../store-customer-metadata-guard"
import fs from "fs"
import path from "path"

const SECRET = "s".repeat(32)
const T = 1_800_000_000 // a fixed "now" in seconds

type Identity = { id: string; app_metadata: Record<string, any> }
/** In-memory auth module: identities of several customers (one customer can hold several sign-in methods). */
function world() {
  const identities: Identity[] = [
    { id: "ai_a_phone", app_metadata: { customer_id: "cus_a" } },
    { id: "ai_a_google", app_metadata: { customer_id: "cus_a" } },
    { id: "ai_b_apple", app_metadata: { customer_id: "cus_b" } },
    { id: "ai_c_phone", app_metadata: { customer_id: "cus_c", [TOKENS_VALID_AFTER]: T - 500 } },
  ]
  const audits: any[] = []
  const sqls: string[] = []
  const scope: any = {
    resolve: (k: string) => ({
      [Modules.AUTH]: {
        listAuthIdentities: async (f: any) => identities.filter((i) => i.id === f.id),
        updateAuthIdentities: async (u: any) => { const i = identities.find((x) => x.id === u.id)!; i.app_metadata = u.app_metadata; return i },
      },
      // The revoke is ONE update statement (jsonb_set + greatest, atomic); this fake applies it the way Postgres does.
      [ContainerRegistrationKeys.PG_CONNECTION]: { raw: async (sql: string, a: any[]) => {
        sqls.push(sql)
        if (!/^\s*update auth_identity/.test(sql)) return { rows: identities.filter((i) => i.app_metadata.customer_id === a[0]) }
        const hit = identities.filter((i) => i.app_metadata.customer_id === a[1])
        for (const i of hit) i.app_metadata = { ...i.app_metadata, [TOKENS_VALID_AFTER]: Math.max(Number(i.app_metadata[TOKENS_VALID_AFTER] ?? 0), Number(a[0])) }
        return { rows: hit.map((i) => ({ id: i.id })) }
      } },
      [ContainerRegistrationKeys.CONFIG_MODULE]: { projectConfig: { http: { jwtSecret: SECRET, jwtExpiresIn: "1d" } } },
      [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (r: any) => { audits.push(r); return r } },
      logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
    } as any)[k],
  }
  return { identities, audits, scope, sqls }
}
const tok = (claims: Record<string, any>) => jwt.sign({ actor_type: "customer", ...claims }, SECRET)
const bearer = (claims: Record<string, any>) => `Bearer ${tok(claims)}`
const res = () => { const r: any = { statusCode: 200, headers: {} as any, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this }, setHeader(k: string, v: string) { this.headers[k] = v } }; return r }
async function guard(scope: any, authorization: string | undefined, path = "/store/sedra/orders") {
  const req: any = { scope, headers: authorization ? { authorization } : {}, originalUrl: path }
  const r = res(); const next = jest.fn()
  await storeCustomerTokenGuard(req, r, next)
  return { req, res: r, next }
}
const refused = (r: any) => [r.res.statusCode, r.res.body?.ok, r.res.body?.error?.code, r.res.body?.error?.details?.reason, r.next.mock.calls.length]
const REFUSED = [401, false, "unauthenticated", "session_revoked", 0]

describe("tokenSignedInAfterMarker", () => {
  it("no marker: every token passes; with a marker only a sign-in after it (auth_time, else iat) passes", () => {
    expect(tokenSignedInAfterMarker({}, { auth_time: 1 })).toBe(true)
    expect(tokenSignedInAfterMarker(undefined, {})).toBe(true)
    const m = { [TOKENS_VALID_AFTER]: T }
    expect(tokenSignedInAfterMarker(m, { auth_time: T - 1 })).toBe(false)
    expect(tokenSignedInAfterMarker(m, { auth_time: T })).toBe(false) // same second counts as before
    expect(tokenSignedInAfterMarker(m, { auth_time: T + 1 })).toBe(true)
    expect(tokenSignedInAfterMarker(m, { iat: T - 1 })).toBe(false) // fallback to iat
    expect(tokenSignedInAfterMarker(m, { iat: T + 1 })).toBe(true)
    expect(tokenSignedInAfterMarker(m, { auth_time: T - 100, iat: T + 100 })).toBe(false) // auth_time wins: a refreshed copy stays revoked
    expect(tokenSignedInAfterMarker(m, {})).toBe(false) // no time at all: fail closed
  })
})

describe("revokeCustomerSessions (sign-out)", () => {
  it("marks every auth identity of that customer only, never moves the marker back, and audits without personal data", async () => {
    const w = world()
    const out = await revokeCustomerSessions(w.scope, "cus_a", T)
    expect(out).toEqual({ revoked: true, valid_after: T, identities: 2 })
    expect(w.identities.filter((i) => i.app_metadata[TOKENS_VALID_AFTER] === T).map((i) => i.id)).toEqual(["ai_a_phone", "ai_a_google"])
    expect(w.identities.find((i) => i.id === "ai_a_phone")!.app_metadata.customer_id).toBe("cus_a") // other keys kept
    expect(w.identities.find((i) => i.id === "ai_b_apple")!.app_metadata[TOKENS_VALID_AFTER]).toBeUndefined() // another customer: untouched
    expect(w.identities.find((i) => i.id === "ai_c_phone")!.app_metadata[TOKENS_VALID_AFTER]).toBe(T - 500)
    await revokeCustomerSessions(w.scope, "cus_a", T - 50) // a stale clock cannot lower it
    expect(w.identities[0].app_metadata[TOKENS_VALID_AFTER]).toBe(T)
    expect(w.audits[0]).toMatchObject({ capability: "customer.sessions.revoke", actor_id: "cus_a", status: "success", channel: "customer" })
    expect(JSON.stringify(w.audits[0])).not.toMatch(/@|\+973/)
  })
  it("N1: the revoke is one atomic SQL update (jsonb_set + greatest), not a read-modify-write per identity", async () => {
    const w = world()
    await revokeCustomerSessions(w.scope, "cus_a", T)
    expect(w.sqls).toHaveLength(1)
    expect(w.sqls[0]).toMatch(/^\s*update auth_identity set app_metadata = jsonb_set\(/)
    expect(w.sqls[0]).toMatch(/greatest\(/)
    expect(w.sqls[0]).toMatch(/app_metadata->>'customer_id' = \?/)
  })
  it("a support-recovery marker is kept (higher), a customer with no identities revokes nothing", async () => {
    const w = world()
    await revokeCustomerSessions(w.scope, "cus_c", T - 900)
    expect(w.identities.find((i) => i.id === "ai_c_phone")!.app_metadata[TOKENS_VALID_AFTER]).toBe(T - 500)
    expect((await revokeCustomerSessions(w.scope, "cus_none", T)).identities).toBe(0)
  })
})

describe("the central guard", () => {
  const before = { actor_id: "cus_a", auth_identity_id: "ai_a_phone", auth_time: T - 3600, iat: T - 3600 }
  const after = { actor_id: "cus_a", auth_identity_id: "ai_a_phone", auth_time: T + 5, iat: T + 5 }

  it("before sign-out every token passes; after it a token from before is refused 401 session_revoked in the standard envelope", async () => {
    const w = world()
    expect((await guard(w.scope, bearer(before))).next).toHaveBeenCalledTimes(1)
    await revokeCustomerSessions(w.scope, "cus_a", T)
    const r = await guard(w.scope, bearer(before))
    expect(refused(r)).toEqual(REFUSED)
    expect(r.res.body.error.user_message).toEqual({ en: expect.any(String), ar: expect.any(String) })
  })
  it("a copied token is refused on any identity of the customer, and on the sedra|foulad customer and store paths alike", async () => {
    const w = world()
    await revokeCustomerSessions(w.scope, "cus_a", T)
    for (const path of ["/store/sedra/orders", "/store/carts/cart_1/complete", "/store/customers/me", "/sedra/customer/account/profile", "/foulad/customer/account/cart", "/sedra/customer/auth/handoff", "/store/sedra/auth/handoff"]) {
      for (const ai of ["ai_a_phone", "ai_a_google"]) {
        expect([path, ai, ...refused(await guard(w.scope, bearer({ ...before, auth_identity_id: ai }), path))]).toEqual([path, ai, ...REFUSED])
      }
    }
  })
  it("a sign-in after the sign-out works again, and a refreshed copy of an old session (same auth_time, newer iat) stays refused", async () => {
    const w = world()
    await revokeCustomerSessions(w.scope, "cus_a", T)
    expect((await guard(w.scope, bearer(after))).next).toHaveBeenCalledTimes(1)
    expect(refused(await guard(w.scope, bearer({ ...before, iat: T + 10 })))).toEqual(REFUSED)
    expect(refused(await guard(w.scope, bearer({ actor_id: "cus_a", auth_identity_id: "ai_a_phone", iat: T - 1 })))).toEqual(REFUSED) // iat fallback
  })
  it("other customers are unaffected: a token of customer B, whatever store it is used on, keeps working", async () => {
    const w = world()
    await revokeCustomerSessions(w.scope, "cus_a", T)
    const b = bearer({ actor_id: "cus_b", auth_identity_id: "ai_b_apple", auth_time: T - 3600, iat: T - 3600 })
    for (const path of ["/store/sedra/orders", "/sedra/customer/account/profile"]) expect((await guard(w.scope, b, path)).next).toHaveBeenCalledTimes(1)
  })
  it("a token whose auth identity was deleted is refused too (account recovery)", async () => {
    const w = world()
    expect(refused(await guard(w.scope, bearer({ actor_id: "cus_a", auth_identity_id: "ai_gone", auth_time: T })))).toEqual(REFUSED)
  })
  it("leaves alone requests it does not own: no token, a forged or expired token, merchant tokens, and sign-in routes", async () => {
    const w = world()
    await revokeCustomerSessions(w.scope, "cus_a", T)
    expect((await guard(w.scope, undefined)).next).toHaveBeenCalledTimes(1)
    expect((await guard(w.scope, `Bearer ${jwt.sign({ actor_type: "customer", actor_id: "cus_a", auth_identity_id: "ai_a_phone", auth_time: 1 }, "x".repeat(32))}`)).next).toHaveBeenCalledTimes(1) // not ours: Medusa rejects it
    expect((await guard(w.scope, `Bearer ${jwt.sign({ actor_type: "user", actor_id: "user_1", auth_identity_id: "ai_a_phone", auth_time: 1 }, SECRET)}`)).next).toHaveBeenCalledTimes(1)
    for (const path of ["/sedra/customer/auth/phone/verify", "/sedra/customer/auth/id-token", "/store/sedra/auth/handoff/exchange", "/foulad/customer/auth/email/start"]) {
      expect([path, (await guard(w.scope, bearer(before), path)).next.mock.calls.length]).toEqual([path, 1])
    }
    expect(isCustomerSignInPath("/sedra/customer/auth/handoff")).toBe(false)
    expect(isCustomerSignInPath("/sedra/customer/auth/handoff/")).toBe(false)
    expect(isCustomerSignInPath("/store/sedra/auth/handoff/exchange")).toBe(true)
  })
  it("remembers a passed check on the request so the route wrapper does not look the token up twice", async () => {
    const w = world()
    const b = bearer(after)
    expect((await guard(w.scope, b)).req.sedraSessionChecked).toBe(b)
  })
  it("is registered on every store route and every customer account route", () => {
    const matchers = (middlewares as any).routes.filter((r: any) => r.middlewares?.includes(storeCustomerTokenGuard)).map((r: any) => r.matcher)
    expect(matchers).toEqual(expect.arrayContaining(["/store/*", "/sedra/customer/*", "/foulad/customer/*"]))
  })
})

describe("refresh and handoff", () => {
  async function refresh(w: ReturnType<typeof world>, claims: Record<string, any>) {
    const req: any = { scope: w.scope, headers: { authorization: bearer(claims) } }
    const r = res(); const next = jest.fn()
    await customerTokenRefresh(req, r, next)
    return { res: r, next }
  }
  it("a revoked session cannot be refreshed (401 session_revoked) while a sign-in after the sign-out can", async () => {
    const w = world()
    const claims = { actor_id: "cus_a", auth_identity_id: "ai_a_phone", auth_provider: "sedra_phone", auth_time: T - 3600, iat: T - 3600 }
    await revokeCustomerSessions(w.scope, "cus_a", T)
    const bad = await refresh(w, claims)
    expect([bad.res.statusCode, bad.res.body?.error?.details?.reason]).toEqual([401, "session_revoked"])
    const ok = await refresh(w, { ...claims, auth_time: T + 5, iat: T + 5 })
    expect([ok.res.statusCode, typeof ok.res.body?.token]).toEqual([200, "string"])
    expect((jwt.decode(ok.res.body.token) as any).auth_time).toBe(T + 5)
  })
  it("a handoff code issued before the sign-out cannot bring the old session to another store", () => {
    const m = { [TOKENS_VALID_AFTER]: T }
    expect(() => assertHandoffCurrent(m, T - 10)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "session_revoked" }) }))
    expect(() => assertHandoffCurrent(m, null)).toThrow()
    expect(() => assertHandoffCurrent(m, T + 1)).not.toThrow()
    expect(() => assertHandoffCurrent({}, null)).not.toThrow()
  })
  it("assertCustomerTokenCurrent (the check behind both) refuses and accepts the same way as the guard", async () => {
    const w = world()
    await revokeCustomerSessions(w.scope, "cus_a", T)
    await expect(assertCustomerTokenCurrent(w.scope, "cus_a", bearer({ auth_identity_id: "ai_a_phone", auth_time: T - 1 }))).rejects.toMatchObject({ details: { reason: "session_revoked" } })
    await expect(assertCustomerTokenCurrent(w.scope, "cus_a", bearer({ auth_identity_id: "ai_a_phone", auth_time: T + 1 }))).resolves.toBeUndefined()
  })
})

describe("POST /sedra/customer/account/sessions/revoke", () => {
  let n = Math.floor(Math.random() * 1e6)
  const call = async (w: ReturnType<typeof world>, claims: Record<string, any>, body: any = {}) => {
    const authorization = bearer(claims)
    const req: any = { scope: w.scope, body, headers: { authorization, "x-forwarded-for": `10.9.${++n % 250}.${n % 250}` }, path: `/sedra/customer/account/sessions/revoke?${n}`, params: {}, query: {}, socket: {}, auth_context: { actor_type: "customer", actor_id: claims.actor_id, auth_identity_id: claims.auth_identity_id } }
    const r = res()
    await (revokeRoute as any)(req, r)
    return { res: r, authorization }
  }
  it("signs the customer out everywhere: the same token, and any copy of it, is refused afterwards", async () => {
    const w = world()
    const claims = { actor_id: "cus_a", auth_identity_id: "ai_a_phone", auth_time: Math.floor(Date.now() / 1000) - 60, iat: Math.floor(Date.now() / 1000) - 60 }
    const { res: r, authorization } = await call(w, claims)
    expect([r.statusCode, r.body.revoked, r.body.identities, r.headers["Cache-Control"]]).toEqual([200, true, 2, "no-store"])
    expect(refused(await guard(w.scope, authorization))).toEqual(REFUSED)
    expect(refused(await guard(w.scope, authorization, "/sedra/customer/account/profile"))).toEqual(REFUSED)
  })
  it("acts only on the token's customer: a customer id in the body is refused, another customer's sessions are untouched", async () => {
    const w = world()
    const claims = { actor_id: "cus_a", auth_identity_id: "ai_a_phone", auth_time: T, iat: T }
    const bad = await call(w, claims, { customer_id: "cus_b" })
    expect([bad.res.statusCode, bad.res.body.error.code]).toEqual([400, "invalid_input"])
    expect(w.identities.find((i) => i.id === "ai_b_apple")!.app_metadata[TOKENS_VALID_AFTER]).toBeUndefined()
    await call(w, claims)
    expect(w.identities.find((i) => i.id === "ai_b_apple")!.app_metadata[TOKENS_VALID_AFTER]).toBeUndefined()
  })
  it("needs a signed-in customer (401) and exists under both paths", async () => {
    const w = world()
    const req: any = { scope: w.scope, body: {}, headers: { "x-forwarded-for": "10.9.200.200" }, path: "/x", params: {}, query: {}, socket: {} }
    const r = res()
    await (revokeRoute as any)(req, r)
    expect(r.statusCode).toBe(401)
    expect(sedraAlias.POST).toBe(revokeRoute)
  })
})

describe("B1: a token without auth_time cannot refresh itself past the marker", () => {
  const stock = { actor_id: "cus_a", auth_identity_id: "ai_a_phone", iat: T - 3600 } // a stock or handed-off token: no auth_time
  async function refresh(w: ReturnType<typeof world>, claims: Record<string, any>) {
    const req: any = { scope: w.scope, headers: { authorization: bearer(claims) } }
    const r = res(); const next = jest.fn()
    await customerTokenRefresh(req, r, next)
    return { res: r, next }
  }
  it("before sign-out it still goes to Medusa's stock refresh; after sign-out the stock refresh is refused 401 session_revoked", async () => {
    const w = world()
    expect((await refresh(w, stock)).next).toHaveBeenCalledTimes(1)
    await revokeCustomerSessions(w.scope, "cus_a", T)
    const r = await refresh(w, stock)
    expect([r.res.statusCode, r.res.body?.error?.details?.reason, r.next.mock.calls.length]).toEqual([401, "session_revoked", 0])
    // Not even a "newer" stock token issued at or before the marker (the refresh would have given it a fresh iat).
    expect((await refresh(w, { ...stock, iat: T })).res.statusCode).toBe(401)
    expect((await refresh(w, { actor_id: "cus_a", auth_identity_id: "ai_a_phone" })).res.statusCode).toBe(401) // no time at all
  })
  it("a stock token issued after the marker, and other customers' tokens, still refresh", async () => {
    const w = world()
    await revokeCustomerSessions(w.scope, "cus_a", T)
    expect((await refresh(w, { ...stock, iat: T + 5 })).next).toHaveBeenCalledTimes(1)
    expect((await refresh(w, { actor_id: "cus_b", auth_identity_id: "ai_b_apple", iat: T - 3600 })).next).toHaveBeenCalledTimes(1)
  })
  it("a support-recovery marker blocks such a token too (as on main)", async () => {
    const w = world()
    expect((await refresh(w, { actor_id: "cus_c", auth_identity_id: "ai_c_phone", iat: T - 900 })).res.statusCode).toBe(401)
  })
})

describe("B2: customers have no cookie sessions", () => {
  const revokedToken = { actor_id: "cus_a", auth_identity_id: "ai_a_phone", auth_time: T - 3600, iat: T - 3600 }
  async function makeSession(w: ReturnType<typeof world>, authorization?: string, session?: any) {
    const req: any = { scope: w.scope, headers: authorization ? { authorization } : {}, session }
    const r = res(); const next = jest.fn()
    await refuseCustomerCookieSession(req, r, next)
    return { res: r, next }
  }
  it("a customer token, revoked or not, cannot create a cookie session through POST /auth/session", async () => {
    const w = world()
    await revokeCustomerSessions(w.scope, "cus_a", T)
    for (const claims of [revokedToken, { ...revokedToken, auth_time: T + 5, iat: T + 5 }, { actor_id: "cus_b", auth_identity_id: "ai_b_apple", iat: T }]) {
      const r = await makeSession(w, bearer(claims))
      expect([r.res.statusCode, r.res.body?.error?.details?.reason, r.next.mock.calls.length]).toEqual([401, "customer_session_unsupported", 0])
    }
  })
  it("merchant and platform sessions are unaffected, and POST /auth/session is registered with the refusal", async () => {
    const w = world()
    expect((await makeSession(w, `Bearer ${jwt.sign({ actor_type: "user", actor_id: "user_1" }, SECRET)}`)).next).toHaveBeenCalledTimes(1)
    expect((await makeSession(w, undefined)).next).toHaveBeenCalledTimes(1)
    const r = (middlewares as any).routes.find((x: any) => x.matcher === "/auth/session")
    expect([r.methods, r.middlewares]).toEqual([["POST"], [refuseCustomerCookieSession]])
  })
  it("a customer cookie session that already exists (made before sign-out) is refused by the guard, with or without a bearer token", async () => {
    const w = world()
    const session = { auth_context: { actor_type: "customer", actor_id: "cus_a", auth_identity_id: "ai_a_phone" } }
    for (const authorization of [undefined, bearer({ ...revokedToken, auth_time: T + 5, iat: T + 5 })]) {
      for (const path of ["/store/customers/me", "/sedra/customer/account/profile", "/store/sedra/orders"]) {
        const req: any = { scope: w.scope, headers: authorization ? { authorization } : {}, originalUrl: path, session }
        const r = res(); const next = jest.fn()
        await storeCustomerTokenGuard(req, r, next)
        expect([path, r.statusCode, r.body?.error?.details?.reason, next.mock.calls.length]).toEqual([path, 401, "customer_session_unsupported", 0])
      }
    }
    const user: any = { scope: w.scope, headers: {}, originalUrl: "/store/sedra/orders", session: { auth_context: { actor_type: "user", actor_id: "user_1" } } }
    const next = jest.fn(); await storeCustomerTokenGuard(user, res(), next)
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe("N4: the routes exempt from the central guard are pinned", () => {
  const API = path.join(__dirname, "../../../api")
  const files = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(path.join(dir, d.name)) : d.name === "route.ts" ? [path.join(dir, d.name)] : [])) : [])
  const toPath = (f: string) => "/" + path.relative(API, path.dirname(f)).split(path.sep).map((s) => s.replace(/^\[(.+)\]$/, ":$1")).join("/")
  it("exactly the sign-in routes are exempt; the handoff start and every account route are guarded", () => {
    const all = ["sedra/customer", "foulad/customer", "store/sedra", "store/foulad"].flatMap((d) => files(path.join(API, d)).map(toPath))
    const exempt = all.filter(isCustomerSignInPath).sort()
    expect(exempt).toEqual([
      "/foulad/customer/auth/:provider/callback", "/foulad/customer/auth/:provider/start", "/foulad/customer/auth/complete", "/foulad/customer/auth/email/start",
      "/foulad/customer/auth/email/verify", "/foulad/customer/auth/id-token", "/foulad/customer/auth/phone/config", "/foulad/customer/auth/phone/start",
      "/foulad/customer/auth/phone/verify", "/foulad/customer/auth/providers",
      "/sedra/customer/auth/:provider/callback", "/sedra/customer/auth/:provider/start", "/sedra/customer/auth/complete", "/sedra/customer/auth/email/start",
      "/sedra/customer/auth/email/verify", "/sedra/customer/auth/id-token", "/sedra/customer/auth/phone/config", "/sedra/customer/auth/phone/start",
      "/sedra/customer/auth/phone/verify", "/sedra/customer/auth/providers",
      "/store/foulad/auth/handoff/exchange", "/store/sedra/auth/handoff/exchange",
    ].sort())
    for (const p of ["/foulad/customer/auth/handoff", "/sedra/customer/auth/handoff", "/store/foulad/auth/handoff", "/store/sedra/auth/handoff", "/sedra/customer/account/sessions/revoke"]) expect([p, isCustomerSignInPath(p)]).toEqual([p, false])
  })
})
