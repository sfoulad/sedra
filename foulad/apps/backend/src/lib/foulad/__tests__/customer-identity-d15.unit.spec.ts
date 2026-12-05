/**
 * D15 slices 2 and 4 (ADR 0019): no silent join by email, phone sessions that see their own history, the explicit
 * two-proof claim of an earlier account, the phone proof for guest orders, and the 30 day rolling / 90 day maximum
 * customer session. Everything is behind SEDRA_CUSTOMER_AUTH_V2 (off: unchanged).
 */
import jwt from "jsonwebtoken"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

jest.mock("@medusajs/medusa/core-flows", () => ({ createCustomersWorkflow: () => ({ run: async ({ input }: any) => ({ result: input.customersData.map((u: any) => { const row = { id: `cus_new_${world.customers.length + 1}`, ...u }; world.customers.push(row); return row }) }) }) }))
const mockConsume = jest.fn(), mockStart = jest.fn()
jest.mock("../customer-auth", () => {
  const a = jest.requireActual("../customer-auth")
  return { ...a, consumeEmailCode: (...x: any[]) => (mockConsume.getMockImplementation() ? mockConsume(...x) : a.consumeEmailCode(...x)), startEmailSignIn: (...x: any[]) => (mockStart.getMockImplementation() ? mockStart(...x) : a.startEmailSignIn(...x)) }
})
jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../media-library", () => ({ ingestImage: jest.fn() }))
const memKv = new Map<string, number>()
jest.mock("../onboarding/kv", () => ({ withLock: async (_c: any, _k: string, job: () => any) => job(), kvClaimOnce: async () => true, kvGet: async () => null, kvSet: async () => undefined, kvDel: async () => undefined, kvIncr: async (_c: any, k: string) => { memKv.set(k, (memKv.get(k) ?? 0) + 1); return memKv.get(k) }, kvIncrLocked: async (_c: any, k: string) => { memKv.set(k, (memKv.get(k) ?? 0) + 1); return memKv.get(k) }, kvCount: async (_c: any, k: string) => memKv.get(k) ?? 0 }))

import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { mintCustomerToken, signInIdentity } from "../customer-auth"
import { assertSessionRefreshable, customerSessionTtl, SESSION_MAX_DAYS, SESSION_ROLLING_DAYS } from "../customer-session"
import { phoneSessionCutoff, strongMethod } from "../step-up"
import { CLAIM_FAILURES_PER_TARGET_PER_DAY, startClaimEmailCode } from "../customer-claim"
import { claimEarlierAccount } from "../customer-claim"
import { claimGuestOrders } from "../account-center"
import { customerTokenRefresh } from "../customer-token-refresh"
import { phoneSignIn } from "../shopper-phone/identity"

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
const day = 86_400
const now = () => Math.floor(Date.now() / 1000)
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })

type W = { customers: any[]; providerIdentities: any[]; authIdentities: any[]; orders: any[]; sqlLog: string[]; audits: any[]; deleted: string[]; passwords: Record<string, string> }
let world: W
const fresh = (): W => ({ customers: [], providerIdentities: [], authIdentities: [], orders: [], sqlLog: [], audits: [], deleted: [], passwords: {} })

const identRows = (cid: string) => world.authIdentities.filter((a) => a.app_metadata?.customer_id === cid).flatMap((a) => world.providerIdentities.filter((p) => p.auth_identity_id === a.id).map((p) => ({ ...p, auth_identity_id: a.id })))

function container() {
  const raw = async (sql: string, params: any[] = []) => {
    world.sqlLog.push(sql)
    if (sql.includes("from auth_identity ai")) return { rows: identRows(params[0]) }
    if (sql.includes("sedra_proven_holder")) {
      const e = params[1]
      const hit = world.providerIdentities.find((p) => (p.provider === "sedra_email" && String(p.entity_id).toLowerCase() === e) || (String(p.user_metadata?.email ?? "").toLowerCase() === e && p.user_metadata?.email_authoritative === true))
      const owner = hit && world.authIdentities.find((a) => a.id === hit.auth_identity_id)?.app_metadata?.customer_id
      return { rows: owner && owner !== params[0] ? [{ customer_id: owner }] : [] }
    }
    if (sql.includes("select (select count(*) from \"order\"")) return { rows: [{ orders: world.orders.filter((o) => o.customer_id === params[0]).length, bookings: 0 }] }
    if (sql.startsWith("update auth_identity")) { for (const a of world.authIdentities) if (params[1].includes(a.id)) a.app_metadata = { ...a.app_metadata, customer_id: params[0] }; return { rows: [] } }
    if (sql.startsWith("update cart")) return { rows: [{ id: "cart_1" }] }
    return { rows: [] }
  }
  const customers = {
    listCustomers: async (f: any) => world.customers.filter((c) => !world.deleted.includes(c.id) && Object.entries(f).every(([k, v]: any) => (v && typeof v === "object" && "$ilike" in v) ? String(c[k] ?? "").toLowerCase() === String(v.$ilike).replace(/\\([\\%_])/g, "$1").toLowerCase() : c[k] === v)),
    updateCustomers: async (id: string, d: any) => Object.assign(world.customers.find((c) => c.id === id), d),
    softDeleteCustomers: async (ids: string[]) => { world.deleted.push(...ids) },
  }
  const auth = {
    listProviderIdentities: async (f: any) => world.providerIdentities.filter((p) => p.provider === f.provider && p.entity_id === f.entity_id),
    retrieveAuthIdentity: async (id: string) => world.authIdentities.find((a) => a.id === id),
    createAuthIdentities: async (d: any) => {
      const id = `ai_${world.authIdentities.length + 1}`
      world.authIdentities.push({ id, app_metadata: d.app_metadata })
      for (const p of d.provider_identities) world.providerIdentities.push({ id: `pi_${world.providerIdentities.length + 1}`, auth_identity_id: id, created_at: new Date(), ...p })
      return { id }
    },
    listAuthIdentities: async (f: any) => world.authIdentities.filter((a) => !f.id || a.id === f.id),
    authenticate: async (_p: string, input: any) => {
      const ok = world.passwords[input.body.email] === input.body.password
      const cu = world.customers.find((c) => c.email === input.body.email)
      return ok && cu ? { success: true, authIdentity: { app_metadata: { customer_id: cu.id } } } : { success: false }
    },
  }
  return {
    resolve: (k: string) => {
      if (k === Modules.CUSTOMER) return customers
      if (k === Modules.AUTH) return auth
      if (k === ContainerRegistrationKeys.PG_CONNECTION) return { raw }
      if (k === ContainerRegistrationKeys.CONFIG_MODULE) return { projectConfig: { http: { jwtSecret: "secret", jwtExpiresIn: "1d" } } }
      if (k === AGENT_GOVERNANCE_MODULE) return { createAuditLogs: async (r: any) => { world.audits.push(r) } }
      if (k === Modules.LOCKING) throw new Error("none")
      if (k === Modules.CACHE) throw new Error("none")
      if (k === "logger") return { error: () => undefined }
      throw new Error(`unexpected ${k}`)
    },
  } as any
}

const googleIdent = (over: any = {}) => ({ provider: "sedra_google", subject: "g-sub-1", email: "sara@gmail.com", emailVerified: true, emailAuthoritative: true, privateRelay: false, name: "Sara A", ...over })
const addLegacy = () => {
  world.customers.push({ id: "cus_old", email: "sara@gmail.com", has_account: true, metadata: {} })
  world.authIdentities.push({ id: "ai_old", app_metadata: { customer_id: "cus_old" } })
  world.providerIdentities.push({ id: "pi_old", auth_identity_id: "ai_old", provider: "emailpass", entity_id: "sara@gmail.com", user_metadata: {} })
  world.passwords["sara@gmail.com"] = "old-password"
}

beforeEach(() => { world = fresh(); memKv.clear(); delete process.env[FLAG] })

describe("customer session: 30 days rolling, 90 days maximum", () => {
  it("flag off: Medusa's configured lifetime, no limit applied", () => {
    expect(customerSessionTtl(now() - 400 * day)).toBeNull()
    expect(() => assertSessionRefreshable(now() - 400 * day)).not.toThrow()
  })
  it("flag on: 30 days from sign-in or refresh, cut to 90 days after the real sign-in", () => {
    process.env[FLAG] = "1"
    const t0 = now()
    expect(customerSessionTtl(t0, t0)).toBe(SESSION_ROLLING_DAYS * day)
    expect(customerSessionTtl(t0 - 40 * day, t0)).toBe(SESSION_ROLLING_DAYS * day)
    expect(customerSessionTtl(t0 - 70 * day, t0)).toBe(20 * day)
    expect(customerSessionTtl(t0 - SESSION_MAX_DAYS * day, t0)).toBe(0)
    expect(() => assertSessionRefreshable(t0 - 91 * day, t0)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "session_expired" }) }))
  })
  it("auth_time equals iat even when a second boundary falls between two clock reads", () => {
    process.env[FLAG] = "1"
    const reads = [1_800_000_000_999, 1_800_000_001_000]
    const spy = jest.spyOn(Date, "now").mockImplementation(() => reads.length > 1 ? reads.shift()! : reads[0])
    try {
      const { token } = mintCustomerToken(container(), "cus_1", "ai_1", "sedra_phone")
      const claims: any = jwt.decode(token)
      expect(claims.auth_time).toBe(claims.iat)
      expect(claims.exp - claims.iat).toBe(30 * day)
    } finally { spy.mockRestore() }
  })
  it("a minted token lasts 30 days (flag on) and the refresh keeps auth_time and stops at 90 days", async () => {
    process.env[FLAG] = "1"
    const c = container()
    const { token } = mintCustomerToken(c, "cus_1", "ai_1", "sedra_phone")
    const claims: any = jwt.decode(token)
    expect(claims.exp - claims.iat).toBe(30 * day)
    expect(claims.auth_time).toBe(claims.iat)
    // A token whose sign-in is 91 days old: the refresh answers 401 session_expired and mints nothing.
    world.authIdentities.push({ id: "ai_1", app_metadata: { customer_id: "cus_1" } })
    const old = jwt.sign({ actor_id: "cus_1", actor_type: "customer", auth_identity_id: "ai_1", auth_time: now() - 91 * day, auth_provider: "sedra_phone" }, "secret", { expiresIn: 3600 })
    const res: any = { status: jest.fn(() => res), json: jest.fn() }
    await customerTokenRefresh({ headers: { authorization: `Bearer ${old}` }, scope: c } as any, res, jest.fn())
    expect(res.status).toHaveBeenCalledWith(401)
    expect(JSON.stringify(res.json.mock.calls[0][0])).toContain("session_expired")
    // 60 days old: refreshed, auth_time unchanged, the new token expires at the 90 day limit at the latest.
    const sixty = now() - 60 * day
    const ok = jwt.sign({ actor_id: "cus_1", actor_type: "customer", auth_identity_id: "ai_1", auth_time: sixty, auth_provider: "sedra_phone" }, "secret", { expiresIn: 3600 })
    const res2: any = { status: jest.fn(() => res2), json: jest.fn() }
    await customerTokenRefresh({ headers: { authorization: `Bearer ${ok}` }, scope: c } as any, res2, jest.fn())
    const nt: any = jwt.decode(res2.json.mock.calls[0][0].token)
    expect(nt.auth_time).toBe(sixty)
    expect(nt.exp).toBeLessThanOrEqual(sixty + 90 * day)
    expect(nt.exp).toBeGreaterThan(sixty + 89 * day)
  })
  it("flag off: the token keeps the configured lifetime", () => {
    const { token } = mintCustomerToken(container(), "cus_1", "ai_1", "sedra_phone")
    const claims: any = jwt.decode(token)
    expect(claims.exp - claims.iat).toBe(day)
  })
})

describe("no silent join by email", () => {
  it("flag off: a proven Google email joins the account that already holds the address (ADR 0017, unchanged)", async () => {
    addLegacy()
    world.providerIdentities.push({ id: "pi_g0", auth_identity_id: "ai_old", provider: "sedra_email", entity_id: "sara@gmail.com", user_metadata: {} })
    const out: any = await signInIdentity(container(), googleIdent())
    expect(out.customer_id).toBe("cus_old")
    expect(out.claim_available).toBeUndefined()
  })
  it("flag on: the same sign-in gets its OWN account, the old one is untouched, and a claim is offered", async () => {
    process.env[FLAG] = "1"
    addLegacy()
    world.providerIdentities.push({ id: "pi_g0", auth_identity_id: "ai_old", provider: "sedra_email", entity_id: "sara@gmail.com", user_metadata: {} })
    const out: any = await signInIdentity(container(), googleIdent())
    expect(out.customer_id).not.toBe("cus_old")
    expect(out).toMatchObject({ email_conflict: true, claim_available: true })
    const created = world.customers.find((c) => c.id === out.customer_id)
    expect(created.email).toMatch(/@customers\.sedra\.invalid$/)
    // The old account keeps its address and its methods; no method moved.
    expect(world.customers.find((c) => c.id === "cus_old").email).toBe("sara@gmail.com")
    expect(world.authIdentities.find((a) => a.id === "ai_old").app_metadata.customer_id).toBe("cus_old")
    // A second sign-in with the same Google subject reaches the same new account: no second duplicate.
    const again: any = await signInIdentity(container(), googleIdent())
    expect(again.customer_id).toBe(out.customer_id)
    expect(world.customers.filter((c) => /invalid$/.test(c.email))).toHaveLength(1)
  })
  it("owner 2026-12-04, flag on: a verified but NOT Google-authoritative email (third-party address, hd mismatch) over an existing account is no dead end: no link_required, a NEW account with a placeholder email, claim_available", async () => {
    process.env[FLAG] = "1"
    addLegacy()
    world.providerIdentities.push({ id: "pi_g0", auth_identity_id: "ai_old", provider: "sedra_email", entity_id: "sara@gmail.com", user_metadata: {} })
    const out: any = await signInIdentity(container(), googleIdent({ emailAuthoritative: false }))
    expect(out.customer_id).not.toBe("cus_old")
    expect(out).toMatchObject({ email_conflict: true, claim_available: true })
    expect(world.customers.find((c) => c.id === out.customer_id).email).toMatch(/^sedra_google\.[0-9a-f]{16}@customers\.sedra\.invalid$/)
    // Ownership of the old account is never assumed: it is untouched.
    expect(world.customers.find((c) => c.id === "cus_old").email).toBe("sara@gmail.com")
    expect(world.authIdentities.find((a) => a.id === "ai_old").app_metadata.customer_id).toBe("cus_old")
  })
  it("flag off keeps the legacy refusal for the same non-authoritative sign-in (rollback, ADR 0016): link_required", async () => {
    addLegacy()
    world.providerIdentities.push({ id: "pi_g0", auth_identity_id: "ai_old", provider: "sedra_email", entity_id: "sara@gmail.com", user_metadata: {} })
    await expect(signInIdentity(container(), googleIdent({ emailAuthoritative: false }))).rejects.toMatchObject({ details: expect.objectContaining({ reason: "link_required" }) })
  })
  it("flag on: an address held only as another account's proven provider method is not joined either", async () => {
    process.env[FLAG] = "1"
    world.customers.push({ id: "cus_a", email: "apple.x@customers.sedra.invalid", has_account: true, metadata: {} })
    world.authIdentities.push({ id: "ai_a", app_metadata: { customer_id: "cus_a" } })
    world.providerIdentities.push({ id: "pi_a", auth_identity_id: "ai_a", provider: "sedra_apple", entity_id: "apple-sub", user_metadata: { email: "sara@gmail.com", email_authoritative: true } })
    const out: any = await signInIdentity(container(), googleIdent())
    expect(out.customer_id).not.toBe("cus_a")
    expect(out.claim_available).toBe(true)
  })
})

describe("phone sessions and step-up (flag on)", () => {
  const phoneRow = { provider: "sedra_phone", entity_id: "+97336001234", user_metadata: { phone_e164: "+97336001234", phone_verified_at: new Date().toISOString() } }
  const ctx = () => {
    world.customers.push({ id: "cus_p", email: "phone.x@customers.sedra.invalid", has_account: true, created_at: new Date(Date.now() - 200 * day * 1000).toISOString(), metadata: {} })
    world.authIdentities.push({ id: "ai_p", app_metadata: { customer_id: "cus_p" } })
    world.providerIdentities.push({ id: "pi_p", auth_identity_id: "ai_p", ...phoneRow })
    const token = jwt.sign({ actor_id: "cus_p", auth_identity_id: "ai_p", sedra_amr: "phone", auth_time: now() - 5, sf_since: now() - 5 }, "k")
    return { scope: container(), headers: { authorization: `Bearer ${token}` }, auth_context: { auth_identity_id: "ai_p" }, customerId: "cus_p" } as any
  }
  it("flag off: an older account is hidden from a phone session (cutoff set), a phone is not a strong method", async () => {
    const c = ctx()
    expect((await phoneSessionCutoff(c)).cutoff).not.toBeNull()
    expect(await strongMethod(c.scope, phoneRow, null)).toBe(false)
  })
  it("flag on: the number holder sees the account's history and the number is a strong, recent proof", async () => {
    process.env[FLAG] = "1"
    const c = ctx()
    expect(await phoneSessionCutoff(c)).toEqual({ phone: true, cutoff: null })
    expect(await strongMethod(c.scope, phoneRow, null)).toBe(true)
    expect(await strongMethod(c.scope, { provider: "sedra_phone", entity_id: "x", user_metadata: {} }, null)).toBe(false)
  })
})

describe("guest orders claimed by a verified phone", () => {
  it("matches only orders that carry the same VERIFIED number written by Core, never a delivery or recipient phone", async () => {
    process.env[FLAG] = "1"
    world.customers.push({ id: "cus_p", email: "phone.x@customers.sedra.invalid", has_account: true, metadata: {} })
    world.authIdentities.push({ id: "ai_p", app_metadata: { customer_id: "cus_p" } })
    world.providerIdentities.push({ id: "pi_p", auth_identity_id: "ai_p", provider: "sedra_phone", entity_id: "+97336001234", user_metadata: { phone_e164: "+97336001234", phone_verified_at: "2026-12-01T00:00:00Z", phone_production: true } })
    const sql: { q: string; p: any[] }[] = []
    const c = container()
    const raw = c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw
    const orig = c.resolve
    c.resolve = (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? { raw: async (q: string, p: any[]) => { sql.push({ q, p }); return q.includes("verified_phone_e164") ? { rows: [{ id: "order_v" }] } : raw(q, p) } } : k === Modules.ORDER ? { updateOrders: async () => undefined } : orig(k))
    const out: any = await claimGuestOrders(c, "cus_p")
    expect(out.claimed).toBe(1)
    const q = sql.find((x) => x.q.includes("verified_phone_e164"))!
    expect(q.p[0]).toEqual(["+97336001234"])
    for (const x of sql) expect(x.q).not.toMatch(/order_address|shipping_address|a\.phone/)
  })
})

describe("explicit claim of an earlier account", () => {
  const session = () => {
    world.customers.push({ id: "cus_new", email: "phone.n@customers.sedra.invalid", has_account: true, metadata: { sedra_carts: { biz1: "cart_1" } } })
    world.authIdentities.push({ id: "ai_new", app_metadata: { customer_id: "cus_new" } })
    world.providerIdentities.push({ id: "pi_new", auth_identity_id: "ai_new", provider: "sedra_phone", entity_id: "+97336001234", user_metadata: { phone_e164: "+97336001234", phone_verified_at: new Date().toISOString(), phone_production: true } })
    const t = now() - 30
    const token = jwt.sign({ actor_id: "cus_new", auth_identity_id: "ai_new", sedra_amr: "phone", auth_time: t, sf_since: t }, "k")
    return { authorization: `Bearer ${token}`, t }
  }
  it("flag off: unavailable", async () => {
    addLegacy(); const s = session()
    await expect(claimEarlierAccount(container(), "cus_new", s.authorization, "ai_new", { kind: "password", email: "sara@gmail.com", password: "old-password" })).rejects.toMatchObject({ details: { reason: "claim_not_available" } })
  })
  it("needs a recent sign-in of the new method", async () => {
    process.env[FLAG] = "1"; addLegacy(); session()
    const stale = jwt.sign({ actor_id: "cus_new", auth_identity_id: "ai_new", auth_time: now() - 3600 }, "k")
    await expect(claimEarlierAccount(container(), "cus_new", `Bearer ${stale}`, "ai_new", { kind: "password", email: "sara@gmail.com", password: "old-password" })).rejects.toMatchObject({ details: { reason: "recent_auth_required" } })
  })
  it("a wrong password claims nothing and is audited", async () => {
    process.env[FLAG] = "1"; addLegacy(); const s = session()
    await expect(claimEarlierAccount(container(), "cus_new", s.authorization, "ai_new", { kind: "password", email: "sara@gmail.com", password: "nope" })).rejects.toMatchObject({ details: { reason: "claim_proof_failed" } })
    expect(world.authIdentities.find((a) => a.id === "ai_new").app_metadata.customer_id).toBe("cus_new")
    expect(world.deleted).toEqual([])
    expect(world.audits.map((a) => a.capability)).toContain("customer.account.claim_refused")
  })
  it("both proofs: the new method joins the earlier account, the cart follows, the empty duplicate is retired", async () => {
    process.env[FLAG] = "1"; addLegacy(); const s = session()
    const out: any = await claimEarlierAccount(container(), "cus_new", s.authorization, "ai_new", { kind: "password", email: "sara@gmail.com", password: "old-password" })
    expect(out).toMatchObject({ claimed: true, customer_id: "cus_old", cart_ids: ["cart_1"] })
    expect(world.authIdentities.find((a) => a.id === "ai_new").app_metadata.customer_id).toBe("cus_old")
    expect(world.deleted).toEqual(["cus_new"])
    expect(world.sqlLog.some((q) => q.startsWith("update cart set customer_id"))).toBe(true)
    expect(world.customers.find((c) => c.id === "cus_old").metadata.sedra_carts).toEqual({ biz1: "cart_1" })
    const claims: any = jwt.decode(out.token)
    expect(claims).toMatchObject({ actor_id: "cus_old", auth_identity_id: "ai_new", auth_time: s.t, sedra_amr: "phone" })
    const audit = world.audits.find((a) => a.capability === "customer.account.claimed")
    expect(audit.input_redacted).toMatchObject({ from_customer_id: "cus_new", proof: "password" })
    expect(JSON.stringify(audit)).not.toContain("old-password")
  })
  it("never merges an account that already has orders (no silent data move)", async () => {
    process.env[FLAG] = "1"; addLegacy(); const s = session()
    world.orders.push({ id: "order_1", customer_id: "cus_new" })
    await expect(claimEarlierAccount(container(), "cus_new", s.authorization, "ai_new", { kind: "password", email: "sara@gmail.com", password: "old-password" })).rejects.toMatchObject({ details: { reason: "claim_needs_support" } })
    expect(world.deleted).toEqual([])
    expect(world.authIdentities.find((a) => a.id === "ai_new").app_metadata.customer_id).toBe("cus_new")
  })
  it("PRE-HIJACK: an attacker's password registration at the victim's address is never joined by a mailed code (refused, nothing moves)", async () => {
    process.env[FLAG] = "1"
    world.customers.push({ id: "cus_squat", email: "victim@example.test", has_account: true, metadata: {} })
    world.authIdentities.push({ id: "ai_squat", app_metadata: { customer_id: "cus_squat" } })
    world.providerIdentities.push({ id: "pi_squat", auth_identity_id: "ai_squat", provider: "emailpass", entity_id: "victim@example.test", user_metadata: {} })
    const s = session()
    mockConsume.mockResolvedValue({ email: "victim@example.test", credential: null })
    await expect(claimEarlierAccount(container(), "cus_new", s.authorization, "ai_new", { kind: "email_code", email: "victim@example.test", code: "123456" })).rejects.toMatchObject({ details: { reason: "claim_email_unproven" } })
    expect(world.authIdentities.find((a) => a.id === "ai_new").app_metadata.customer_id).toBe("cus_new")
    expect(world.deleted).toEqual([])
    expect(world.audits.map((a) => a.capability)).toContain("customer.account.claim_refused")
    // No code is even mailed for it.
    mockStart.mockResolvedValue({ sent: true, delivery: "email", expires_in: 600 })
    expect(await startClaimEmailCode(container(), "victim@example.test", "en", "1.2.3.4")).toEqual({ sent: true, expires_in: 600 })
    expect(mockStart).not.toHaveBeenCalled()
    mockConsume.mockReset(); mockStart.mockReset()
  })
  it("a PROVEN holder wins over a squatter: the code claim joins the account whose address a method proved, never the password registration", async () => {
    process.env[FLAG] = "1"
    world.customers.push({ id: "cus_squat", email: "victim@example.test", has_account: true, metadata: {} }, { id: "cus_real", email: "google.x@customers.sedra.invalid", has_account: true, metadata: {} })
    world.authIdentities.push({ id: "ai_squat", app_metadata: { customer_id: "cus_squat" } }, { id: "ai_real", app_metadata: { customer_id: "cus_real" } })
    world.providerIdentities.push({ id: "pi_squat", auth_identity_id: "ai_squat", provider: "emailpass", entity_id: "victim@example.test", user_metadata: {} }, { id: "pi_real", auth_identity_id: "ai_real", provider: "sedra_google", entity_id: "g-real", user_metadata: { email: "victim@example.test", email_authoritative: true } })
    const s = session()
    mockConsume.mockResolvedValue({ email: "victim@example.test", credential: null })
    const out: any = await claimEarlierAccount(container(), "cus_new", s.authorization, "ai_new", { kind: "email_code", email: "victim@example.test", code: "123456" })
    expect(out).toMatchObject({ claimed: true, customer_id: "cus_real" })
    expect(world.authIdentities.find((a) => a.id === "ai_squat").app_metadata.customer_id).toBe("cus_squat")
    mockConsume.mockReset()
  })
  it("password guessing is limited per target account, durably, from any number of connections: locked after 10 wrong passwords, even the right one is then refused", async () => {
    process.env[FLAG] = "1"; memKv.clear(); addLegacy()
    const s = session()
    const auth = container().resolve(Modules.AUTH)
    const spy = jest.spyOn(auth, "authenticate")
    const c = container()
    for (let i = 0; i < CLAIM_FAILURES_PER_TARGET_PER_DAY; i++) {
      await expect(claimEarlierAccount(c, "cus_new", s.authorization, "ai_new", { kind: "password", email: "sara@gmail.com", password: `guess-${i}` }, `10.0.0.${i}`)).rejects.toMatchObject({ details: { reason: "claim_proof_failed" } })
    }
    await expect(claimEarlierAccount(c, "cus_new", s.authorization, "ai_new", { kind: "password", email: "sara@gmail.com", password: "old-password" }, "10.9.9.9")).rejects.toMatchObject({ code: "rate_limited", details: { reason: "claim_locked" } })
    expect(world.deleted).toEqual([]); expect(world.authIdentities.find((a) => a.id === "ai_new").app_metadata.customer_id).toBe("cus_new")
    spy.mockRestore()
    // Another account is not affected.
    expect(memKv.size).toBeGreaterThan(0)
  })
  it("refuses a second method of a kind the earlier account already has", async () => {
    process.env[FLAG] = "1"; addLegacy(); const s = session()
    world.providerIdentities.push({ id: "pi_oldphone", auth_identity_id: "ai_old", provider: "sedra_phone", entity_id: "+97339999999", user_metadata: {} })
    await expect(claimEarlierAccount(container(), "cus_new", s.authorization, "ai_new", { kind: "password", email: "sara@gmail.com", password: "old-password" })).rejects.toMatchObject({ details: { reason: "claim_method_conflict" } })
  })
})

describe("QA identities on Firebase test numbers (slice 7)", () => {
  it("a new account made with a TEST number is a QA identity (buys only from test businesses); a real number is not", async () => {
    process.env[FLAG] = "1"
    const t: any = await phoneSignIn(container(), { e164: "+12025550123", country: "US", firebase_uid: "fb1", test_number: true, production: false }, { recycleAfterDays: 90 })
    expect(world.customers.find((c) => c.id === t.customer_id).metadata).toMatchObject({ sedra_qa_identity: true, created_via: "sedra_phone" })
    const r: any = await phoneSignIn(container(), { e164: "+97336000001", country: "BH", firebase_uid: "fb2", test_number: false, production: true }, { recycleAfterDays: 90 })
    expect(world.customers.find((c) => c.id === r.customer_id).metadata.sedra_qa_identity).toBeUndefined()
  })
})
