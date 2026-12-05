/**
 * Secure shopper account linking (owner decision 2026-11-30): add Google, Apple, an email address or a verified phone
 * to an EXISTING signed-in account, with a fresh sign-in by that method; never merge; refuse a method owned elsewhere;
 * audited. Web link mode is bound to the session (customer + recent sign-in) and to the browser (binding secret).
 * Real route handlers and real token verification against a local key; in-memory modules.
 */
import crypto from "crypto"
import jwt from "jsonwebtoken"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
jest.mock("jwks-rsa", () => () => ({ getSigningKey: (_kid: string, cb: any) => cb(null, { getPublicKey: () => publicKey.export({ type: "spki", format: "pem" }) }) }))
jest.mock("../scope", () => ({ TenantScope: {} }))
const created = { customers: [] as any[] }
jest.mock("@medusajs/medusa/core-flows", () => ({
  createCustomersWorkflow: () => ({ run: async ({ input }: any) => ({ result: input.customersData.map((u: any) => { const row = { id: `cus_new_${created.customers.length + 1}`, ...u }; created.customers.push(row); return row }) }) }),
}))

import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { finishOAuth } from "../customer-oauth"
import { POST as linkStart } from "../../../api/foulad/customer/account/link/start/route"
import { POST as linkComplete } from "../../../api/foulad/customer/account/link/complete/route"
import { POST as emailStart } from "../../../api/foulad/customer/account/link/email/start/route"
import { POST as emailVerify } from "../../../api/foulad/customer/account/link/email/verify/route"
import { POST as addMethod } from "../../../api/foulad/customer/account/sign-in-methods/route"
import { DELETE as removeMethod } from "../../../api/foulad/customer/account/sign-in-methods/[id]/route"
import { POST as deleteAccount } from "../../../api/foulad/customer/account/delete/route"
import { POST as saveProfile } from "../../../api/foulad/customer/account/profile/route"
import { POST as claimOrders } from "../../../api/foulad/customer/account/claim-orders/route"
import { GET as listAddresses } from "../../../api/foulad/customer/account/addresses/route"
import { GET as exportData } from "../../../api/foulad/customer/account/export/route"
import { GET as listOrders } from "../../../api/foulad/customer/account/orders/route"
import { GET as getOrder } from "../../../api/foulad/customer/account/orders/[id]/route"
import { GET as getProfile } from "../../../api/foulad/customer/account/profile/route"
import { GET as listMethods } from "../../../api/foulad/customer/account/sign-in-methods/route"
import { GET as getPrefs } from "../../../api/foulad/customer/account/preferences/route"
import { GET as getWishlist } from "../../../api/foulad/customer/account/wishlist/route"
import { linkIdentToCustomer, mintCustomerToken } from "../customer-auth"
import { exchangeHandoff, startHandoff } from "../customers"
// Legacy (opt-out) path: sign-in-first is the code default now (owner 2026-12-05), so these tests pin SEDRA_CUSTOMER_AUTH_V2=0.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

const WEB = "159424665790-store.apps.googleusercontent.com"
const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
const googleToken = (claims: Record<string, unknown>) => jwt.sign({ iss: "https://accounts.google.com", aud: WEB, azp: WEB, email_verified: true, ...claims }, pem, { algorithm: "RS256", keyid: "k", expiresIn: 300 })
/** A Firebase phone token; the default number is a fictional test number (ADR 0018: real numbers need Core-sent SMS). */
const phoneToken = (sub: string, number = "+16505550123") => jwt.sign({ iss: "https://securetoken.google.com/sedra-test", aud: "sedra-test", sub, phone_number: number, auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: "phone" } }, pem, { algorithm: "RS256", keyid: "k", expiresIn: 300 })

/** `accountCreated`: when cus_me was created (default: a day ago). `items`: created_at of orders/addresses/bookings by id. */
function world(o: { accountCreated?: Date; items?: Record<string, Date> } = {}) {
  created.customers.length = 0
  const customers = [{ id: "cus_me", email: "me@outlook.com", has_account: true, created_at: o.accountCreated ?? new Date(Date.now() - 864e5) }, { id: "cus_other", email: "other@gmail.com", has_account: true, created_at: new Date(Date.now() - 864e5) }]
  const pis: any[] = [
    { id: "pi_me", provider: "emailpass", entity_id: "me@outlook.com", auth_identity_id: "ai_me", customer_id: "cus_me", user_metadata: {}, created_at: new Date() },
    { id: "pi_other", provider: "sedra_google", entity_id: "g-taken", auth_identity_id: "ai_other", customer_id: "cus_other", user_metadata: { email: "other@gmail.com" }, created_at: new Date() },
    // The email-code methods the test sessions signed in with (strong methods).
    { id: "pi_me_code", provider: "sedra_email", entity_id: "me.code@example.com", auth_identity_id: "authid_cus_me", customer_id: "cus_me", user_metadata: {}, created_at: new Date() },
    { id: "pi_other_code", provider: "sedra_email", entity_id: "other.code@example.com", auth_identity_id: "authid_cus_other", customer_id: "cus_other", user_metadata: {}, created_at: new Date() },
  ]
  const auditLogs: any[] = []
  const logs: string[] = []
  const cache = new Map<string, any>()
  const auth = {
    listProviderIdentities: async (f: any) => pis.filter((p) => p.provider === f.provider && p.entity_id === f.entity_id),
    retrieveAuthIdentity: async (id: string) => ({ id, app_metadata: { customer_id: pis.find((p) => p.auth_identity_id === id)?.customer_id } }),
    updateProviderIdentities: async (rows: any[]) => { for (const r of rows) Object.assign(pis.find((p) => p.id === r.id) ?? {}, r) },
    createAuthIdentities: jest.fn(async (r: any) => { const id = `ai_${pis.length + 1}`; for (const p of r.provider_identities) pis.push({ id: `pi_${pis.length + 1}`, ...p, auth_identity_id: id, customer_id: r.app_metadata.customer_id, created_at: new Date() }); return { id } }),
  }
  const container = {
    resolve: (k: string) => ({
      [Modules.AUTH]: auth,
      [Modules.CUSTOMER]: { listCustomerAddresses: async () => [], updateCustomers: async () => ({}), listCustomers: async (f: any) => customers.filter((c: any) => Object.entries(f).every(([key, v]: [string, any]) => (v && typeof v === "object" && "$ilike" in v ? String(c[key]).toLowerCase() === String(v.$ilike).replace(/\\([\\%_])/g, "$1").toLowerCase() : c[key] === v))) },
      [Modules.CACHE]: { set: async (k: string, v: any) => { cache.set(k, v) }, get: async (k: string) => cache.get(k), invalidate: async (k: string) => { cache.delete(k) } },
      [ContainerRegistrationKeys.PG_CONNECTION]: { raw: async (sql: string, a: any[]) => {
        if (/sedra_item_created/.test(sql)) return { rows: o.items?.[a[0]] ? [{ created_at: o.items[a[0]] }] : [] }
        if (/sedra_proven_holder/.test(sql)) {
          const [except, e] = a
          const hit = pis.find((p) => p.customer_id !== except && ((p.provider === "sedra_email" && String(p.entity_id).toLowerCase() === e) || (String(p.user_metadata?.email ?? "").toLowerCase() === e && p.user_metadata?.email_authoritative === true)))
          return { rows: hit ? [{ customer_id: hit.customer_id }] : [] }
        }
        return { rows: pis.filter((p) => p.customer_id === a[0]) }
      } },
      [ContainerRegistrationKeys.CONFIG_MODULE]: { projectConfig: { http: { jwtSecret: "s".repeat(32), jwtExpiresIn: "1d" } } },
      [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (r: any) => { auditLogs.push(r); return r } },
      logger: { info: (m: string) => logs.push(m), error: jest.fn(), warn: jest.fn() },
    } as any)[k],
  }
  return { container, pis, auditLogs, logs, customers }
}

let seq = 0
async function call(handler: any, container: any, body: any, customerId: string | null, authorization?: string) {
  const req: any = { scope: container, body, headers: { "x-forwarded-for": `10.7.${++seq % 250}.1`, ...(authorization ? { authorization } : {}) }, path: `/l/${seq}`, params: {}, query: {}, socket: {}, auth_context: customerId ? { actor_type: "customer", actor_id: customerId } : undefined }
  const res: any = { statusCode: 200, setHeader() {}, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this } }
  await handler(req, res)
  return res
}
/** A session from a STRONG sign-in (an email code; the account has that method, see world()). */
const bearer = (customerId: string, ageSeconds = 0, amr = "email_code", authIdentity = `authid_${customerId}`) =>
  `Bearer ${jwt.sign({ actor_id: customerId, actor_type: "customer", auth_identity_id: authIdentity, sedra_amr: amr, auth_time: Math.floor(Date.now() / 1000) - ageSeconds }, "s".repeat(32))}`

/** Runs the provider leg: the browser follows the start URL, Google returns a code, Core exchanges it for an ID token. */
async function providerLeg(w: ReturnType<typeof world>, startUrl: string, sub: string, email: string) {
  const u = new URL(startUrl)
  const idToken = googleToken({ sub, email, nonce: u.searchParams.get("nonce") })
  const fetchSpy = jest.spyOn(global, "fetch" as any).mockResolvedValue({ json: async () => ({ id_token: idToken }) } as any)
  try { return await finishOAuth(w.container, "google", { code: "auth-code", state: u.searchParams.get("state")! }) }
  finally { fetchSpy.mockRestore() }
}
async function startFor(w: ReturnType<typeof world>, customerId: string, binding: string, age = 0) {
  return call(linkStart, w.container, { provider: "google", binding_hash: sha(binding) }, customerId, bearer(customerId, age))
}

const saved = { ...process.env }
beforeAll(() => {
  Object.assign(process.env, { GOOGLE_AUDIENCES: `${WEB},ios-client`, CUSTOMER_GOOGLE_CLIENT_ID: WEB, CUSTOMER_GOOGLE_CLIENT_SECRET: "secret", FIREBASE_PROJECT_ID: "sedra-test", CUSTOMER_PHONE_SIGNIN: "1", NODE_ENV: "test", SEDRA_ACCOUNT_URL: "https://sedra.one/account" })
})
afterAll(() => { process.env = saved })

describe("web link mode (redirect sign-in bound to the session and the browser)", () => {
  const binding = "b".repeat(64)
  it("adds Google to the signed-in account: same customer, order history kept, audited", async () => {
    const w = world()
    const start = await startFor(w, "cus_me", binding)
    expect(start.statusCode).toBe(200)
    expect(start.body.url).toMatch(/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/)
    const back = await providerLeg(w, start.body.url, "g-new", "me@outlook.com")
    expect(back).toMatch(/^https:\/\/sedra\.one\/account\/security\/link\/complete\?code=sdr_lnk_/)
    // Nothing is attached before the account page completes with the same session and browser.
    expect(w.pis.filter((p) => p.entity_id === "g-new")).toHaveLength(0)
    const code = new URL(back).searchParams.get("code")!
    const done = await call(linkComplete, w.container, { code, binding }, "cus_me", bearer("cus_me"))
    expect([done.statusCode, done.body.linked]).toEqual([200, "google"])
    expect(w.pis.find((p) => p.entity_id === "g-new")).toMatchObject({ provider: "sedra_google", customer_id: "cus_me" })
    expect(created.customers).toHaveLength(0)
    expect(w.auditLogs).toEqual([expect.objectContaining({ capability: "customer.sign_in_methods.link", actor_id: "cus_me", input_redacted: { provider: "google" } })])
  })
  it("login CSRF: a flow started for the attacker's account cannot be completed in the victim's session", async () => {
    const w = world()
    const start = await startFor(w, "cus_other", binding)
    const back = await providerLeg(w, start.body.url, "g-victim", "victim@gmail.com")
    const code = new URL(back).searchParams.get("code")!
    const r = await call(linkComplete, w.container, { code, binding: "v".repeat(64) }, "cus_me", bearer("cus_me"))
    expect([r.statusCode, r.body.error.details]).toEqual([403, { reason: "link_not_bound" }])
    expect(w.pis.filter((p) => p.entity_id === "g-victim")).toHaveLength(0)
  })
  it("the browser binding must match, and the code works once", async () => {
    const w = world()
    const start = await startFor(w, "cus_me", binding)
    const code = new URL(await providerLeg(w, start.body.url, "g-2", "me@outlook.com")).searchParams.get("code")!
    const wrong = await call(linkComplete, w.container, { code, binding: "x".repeat(64) }, "cus_me", bearer("cus_me"))
    expect([wrong.statusCode, wrong.body.error.details]).toEqual([403, { reason: "link_not_bound" }])
    const again = await call(linkComplete, w.container, { code, binding }, "cus_me", bearer("cus_me"))
    expect([again.statusCode, again.body.error.details]).toEqual([403, { reason: "link_expired" }])
  })
  it("a tampered or unknown state never links (the callback answers with an error page)", async () => {
    const w = world()
    const r = await finishOAuth(w.container, "google", { code: "c", state: "forged-state" })
    expect(r).toMatch(/error=expired/)
  })
  it("needs a recent sign-in to start and to complete", async () => {
    const w = world()
    const stale = await startFor(w, "cus_me", binding, 11 * 60)
    expect([stale.statusCode, stale.body.error.details.reason]).toEqual([403, "recent_auth_required"])
    const start = await startFor(w, "cus_me", binding)
    const code = new URL(await providerLeg(w, start.body.url, "g-3", "me@outlook.com")).searchParams.get("code")!
    const late = await call(linkComplete, w.container, { code, binding }, "cus_me", bearer("cus_me", 11 * 60))
    expect([late.statusCode, late.body.error.details.reason]).toEqual([403, "recent_auth_required"])
  })
  it("refuses a method that belongs to another account (no merge), audited", async () => {
    const w = world()
    const start = await startFor(w, "cus_me", binding)
    const code = new URL(await providerLeg(w, start.body.url, "g-taken", "other@gmail.com")).searchParams.get("code")!
    const r = await call(linkComplete, w.container, { code, binding }, "cus_me", bearer("cus_me"))
    expect([r.statusCode, r.body.error.details]).toEqual([409, { reason: "identity_in_use" }])
    expect(w.pis.find((p) => p.entity_id === "g-taken")!.customer_id).toBe("cus_other")
    expect(w.auditLogs).toEqual([expect.objectContaining({ capability: "customer.sign_in_methods.link_refused", status: "denied" })])
  })
  it("requires a session and a well-formed binding", async () => {
    const w = world()
    expect((await call(linkStart, w.container, { provider: "google", binding_hash: sha(binding) }, null)).statusCode).toBe(401)
    expect((await call(linkStart, w.container, { provider: "google", binding_hash: "z".repeat(64) }, "cus_me", bearer("cus_me"))).statusCode).toBe(400)
  })
})

describe("email code link (web and apps)", () => {
  it("adds an email address proven by a code; a wrong code links nothing", async () => {
    const w = world()
    expect((await call(emailStart, w.container, { email: "me@outlook.com" }, "cus_me", bearer("cus_me"))).statusCode).toBe(200)
    const code = /code=(\d{6})/.exec(w.logs.join("\n"))![1]
    const bad = await call(emailVerify, w.container, { email: "me@outlook.com", code: code === "000000" ? "111111" : "000000" }, "cus_me", bearer("cus_me"))
    expect(bad.statusCode).not.toBe(200)
    const ok = await call(emailVerify, w.container, { email: "me@outlook.com", code }, "cus_me", bearer("cus_me"))
    expect([ok.statusCode, ok.body.linked]).toEqual([200, "email"])
    expect(w.pis.find((p) => p.provider === "sedra_email" && p.entity_id === "me@outlook.com")).toMatchObject({ customer_id: "cus_me" })
    expect(w.auditLogs.at(-1)).toMatchObject({ capability: "customer.sign_in_methods.link", input_redacted: { provider: "email" } })
  })
  it("needs a recent sign-in", async () => {
    const w = world()
    await call(emailStart, w.container, { email: "me@outlook.com" }, "cus_me", bearer("cus_me"))
    const code = /code=(\d{6})/.exec(w.logs.join("\n"))![1]
    const r = await call(emailVerify, w.container, { email: "me@outlook.com", code }, "cus_me", bearer("cus_me", 11 * 60))
    expect([r.statusCode, r.body.error.details.reason]).toEqual([403, "recent_auth_required"])
  })
})

describe("apps: a client-obtained Firebase token links only a fictional test number (ADR 0018)", () => {
  it("a real number is refused with phone_flow_required and nothing is linked", async () => {
    const w = world()
    const r = await call(addMethod, w.container, { provider: "phone", id_token: phoneToken("fb-real", "+97333001122") }, "cus_me", bearer("cus_me"))
    expect([r.statusCode, r.body.error.details]).toEqual([409, { reason: "phone_flow_required" }])
    expect(w.pis.some((p) => p.entity_id === "fb-real")).toBe(false)
  })
})

describe("apps: POST /sedra/customer/account/sign-in-methods follows the same rules", () => {
  it("adds a verified phone with a fresh Firebase token; refuses one that belongs to another account", async () => {
    const w = world()
    const ok = await call(addMethod, w.container, { provider: "phone", id_token: phoneToken("fb-1") }, "cus_me", bearer("cus_me"))
    expect(ok.statusCode).toBe(200)
    expect(w.pis.find((p) => p.provider === "sedra_phone")).toMatchObject({ entity_id: "fb-1", customer_id: "cus_me" })
    w.pis.push({ id: "pi_p2", provider: "sedra_phone", entity_id: "fb-2", auth_identity_id: "ai_p2", customer_id: "cus_other", user_metadata: {} })
    const taken = await call(addMethod, w.container, { provider: "phone", id_token: phoneToken("fb-2") }, "cus_me", bearer("cus_me"))
    expect([taken.statusCode, taken.body.error.details]).toEqual([409, { reason: "identity_in_use" }])
    expect(w.auditLogs.map((a) => a.capability)).toEqual(["customer.sign_in_methods.link", "customer.sign_in_methods.link_refused"])
  })
  it("needs a recent sign-in", async () => {
    const w = world()
    const r = await call(addMethod, w.container, { provider: "phone", id_token: phoneToken("fb-3") }, "cus_me", bearer("cus_me", 11 * 60))
    expect(r.statusCode).toBe(403)
  })
})

describe("review fixes", () => {
  const binding = "b".repeat(64)
  it("completeLink checks the customer: the same browser binding with another signed-in customer is refused", async () => {
    const w = world()
    const start = await startFor(w, "cus_other", binding)
    const code = new URL(await providerLeg(w, start.body.url, "g-x", "x@gmail.com")).searchParams.get("code")!
    const r = await call(linkComplete, w.container, { code, binding }, "cus_me", bearer("cus_me"))
    expect([r.statusCode, r.body.error.details]).toEqual([403, { reason: "link_not_bound" }])
    expect(w.pis.filter((p) => p.entity_id === "g-x")).toHaveLength(0)
  })
  it("a link is refused when another account already holds a PROVEN method for that email (409 identity_in_use, audited)", async () => {
    const w = world()
    w.pis.push({ id: "pi_sec", provider: "sedra_email", entity_id: "shared@gmail.com", auth_identity_id: "ai_sec", customer_id: "cus_other", user_metadata: {} })
    const r = await call(addMethod, w.container, { provider: "phone", id_token: phoneToken("fb-9") }, "cus_me", bearer("cus_me"))
    expect(r.statusCode).toBe(200) // a phone has no email: unaffected
    const start = await startFor(w, "cus_me", binding)
    const code = new URL(await providerLeg(w, start.body.url, "g-shared", "shared@gmail.com")).searchParams.get("code")!
    const refused = await call(linkComplete, w.container, { code, binding }, "cus_me", bearer("cus_me"))
    expect([refused.statusCode, refused.body.error.details]).toEqual([409, { reason: "identity_in_use" }])
    expect(w.pis.filter((p) => p.entity_id === "g-shared")).toHaveLength(0)
    expect(w.auditLogs.at(-1)).toMatchObject({ capability: "customer.sign_in_methods.link_refused", result_summary: { reason: "identity_in_use" } })
  })
  it("link codes and sign-in codes are separate: a link code cannot sign in and a sign-in code cannot link", async () => {
    const w = world()
    await call(emailStart, w.container, { email: "me@outlook.com" }, "cus_me", bearer("cus_me"))
    const linkCode = /code=(\d{6})/.exec(w.logs.join("\n"))![1]
    expect(w.logs.join("\n")).toMatch(/Code to add this email to your Sedra account/)
    const { verifyEmailCode, startEmailSignIn } = require("../customer-auth")
    await expect(verifyEmailCode(w.container, "me@outlook.com", linkCode)).rejects.toBeTruthy()
    w.logs.length = 0
    await startEmailSignIn(w.container, "me@outlook.com", "en", null, "cust")
    const signInCode = /code=(\d{6})/.exec(w.logs.join("\n"))![1]
    const r = await call(emailVerify, w.container, { email: "me@outlook.com", code: signInCode }, "cus_me", bearer("cus_me"))
    expect(r.statusCode).not.toBe(200)
    expect(w.pis.some((p) => p.provider === "sedra_email" && p.entity_id === "me@outlook.com")).toBe(false)
  })
  it("every failed link attempt is audited with a reason code and no personal data", async () => {
    const w = world()
    await startFor(w, "cus_me", binding, 11 * 60)
    await call(linkComplete, w.container, { code: "sdr_lnk_" + "q".repeat(30), binding }, "cus_me", bearer("cus_me"))
    await call(addMethod, w.container, { provider: "google", id_token: "eyJ" + "x".repeat(40) }, "cus_me", bearer("cus_me"))
    const refused = w.auditLogs.filter((a) => a.capability === "customer.sign_in_methods.link_refused")
    expect(refused.map((a) => a.result_summary.reason)).toEqual(["recent_auth_required", "link_expired", "unauthenticated"])
    expect(JSON.stringify(refused)).not.toMatch(/@|eyJ/)
  })
})

describe("no duplicate account for an email that is already another account's proven secondary method", () => {
  it("a new Google sign-in with that email joins the account that holds it", async () => {
    const w = world()
    w.pis.push({ id: "pi_sec", provider: "sedra_email", entity_id: "second@gmail.com", auth_identity_id: "ai_sec", customer_id: "cus_me", user_metadata: {} })
    const { POST: idToken } = require("../../../api/foulad/customer/auth/id-token/route")
    const fetchSpy = jest.spyOn(global, "fetch" as any)
    try {
      const r = await call(idToken, w.container, { provider: "google", id_token: jwt.sign({ iss: "https://accounts.google.com", aud: "ios-client", azp: "ios-client", email_verified: true, sub: "g-sec", email: "second@gmail.com" }, pem, { algorithm: "RS256", keyid: "k", expiresIn: 300 }) }, null)
      expect([r.statusCode, r.body.customer_id]).toEqual([200, "cus_me"])
      expect(created.customers).toHaveLength(0)
    } finally { fetchSpy.mockRestore() }
  })
})

describe("step-up: SMS ownership alone never authorises account changes or exposes earlier history", () => {
  /** A phone session: the account has a phone method (authid_phone_<id>) besides its email-code method. */
  function phoneWorld(o: { accountCreated?: Date; items?: Record<string, Date> } = {}) {
    const w = world(o)
    w.pis.push({ id: "pi_me_phone", provider: "sedra_phone", entity_id: "fb-me", auth_identity_id: "authid_phone_cus_me", customer_id: "cus_me", user_metadata: {}, created_at: new Date() })
    return w
  }
  const phone = (age = 0) => bearer("cus_me", age, "phone", "authid_phone_cus_me")
  const callWith = async (h: any, w: any, body: any, authorization: string, params: any = {}) => {
    const req: any = { scope: w.container, body, headers: { "x-forwarded-for": `10.8.${++seq % 250}.1`, authorization }, path: `/s/${seq}`, params, query: {}, socket: {}, auth_context: { actor_type: "customer", actor_id: "cus_me" } }
    const res: any = { statusCode: 200, setHeader() {}, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this } }
    await h(req, res)
    return res
  }
  it("customer tokens carry sedra_amr from the sign-in method, and the store handoff keeps it", async () => {
    const w = world()
    for (const [provider, amr] of [["sedra_email", "email_code"], ["sedra_google", "google"], ["sedra_apple", "apple"], ["sedra_phone", "phone"], ["emailpass", "emailpass"]]) {
      const t = jwt.decode(mintCustomerToken(w.container, "cus_me", "ai", provider).token) as any
      expect(t.sedra_amr).toBe(amr)
      // A phone sign-in's window starts at its own sign-in time.
      expect(t.sf_since).toBe(amr === "phone" ? t.auth_time : undefined)
    }
    const challenge = crypto.createHash("sha256").update("v".repeat(43)).digest("base64url")
    ;(w.container as any).resolve = ((orig: any) => (k: string) => (k === "foulad_website" ? { listDomains: async () => [] } : k === Modules.AUTH ? { ...orig(k), retrieveAuthIdentity: async () => ({ id: "ai", app_metadata: { customer_id: "cus_me" }, provider_identities: [] }) } : orig(k)))(w.container.resolve)
    // The auth identity's method decides sedra_amr (here a phone method), whatever the inbound token claimed; the
    // phone window (sf_since) is kept.
    ;(w.container as any).resolve = ((orig: any) => (k: string) => (k === Modules.AUTH ? { ...orig(k), retrieveAuthIdentity: async () => ({ id: "ai", app_metadata: { customer_id: "cus_me" }, provider_identities: [{ provider: "sedra_phone" }] }) } : orig(k)))(w.container.resolve)
    const { code } = await startHandoff(w.container, { actor_id: "cus_me", auth_identity_id: "ai" }, "localhost", challenge, 123, 120, `Bearer ${jwt.sign({ auth_identity_id: "ai" }, "t")}`)
    expect((jwt.decode((await exchangeHandoff(w.container, "local", code, "v".repeat(43), "localhost")).token) as any)).toMatchObject({ auth_time: 123, sedra_amr: "phone", sf_since: 120 })
    const g = await startHandoff(w.container, { actor_id: "cus_me", auth_identity_id: "ai" }, "localhost", challenge, 456, null, `Bearer ${jwt.sign({ auth_identity_id: "ai" }, "t")}`)
    expect((jwt.decode((await exchangeHandoff(w.container, "local", g.code, "v".repeat(43), "localhost")).token) as any)).toMatchObject({ auth_time: 456, sedra_amr: "phone", sf_since: 456 })
  })
  it("a phone session cannot link, unlink, change name, delete the account or claim orders: 403 step_up_required with the strong methods", async () => {
    const w = phoneWorld()
    const attempts: [string, any, any, any][] = [
      ["link start", linkStart, { provider: "google", binding_hash: "a".repeat(64) }, {}],
      ["link complete", linkComplete, { code: "sdr_lnk_" + "c".repeat(30), binding: "b".repeat(64) }, {}],
      ["email link", emailVerify, { email: "x@gmail.com", code: "123456" }, {}],
      ["app link", addMethod, { provider: "phone", id_token: phoneToken("fb-z") }, {}],
      ["unlink", removeMethod, undefined, { id: "pi_me" }],
      ["delete", deleteAccount, { confirm: "DELETE" }, {}],
      ["name change", saveProfile, { first_name: "Mallory" }, {}],
      ["claim orders", claimOrders, undefined, {}],
    ]
    for (const [label, h, body, params] of attempts) {
      const r = await callWith(h, w, body, phone(), params)
      expect([label, r.statusCode, r.body?.error?.details]).toEqual([label, 403, { reason: "step_up_required", methods: ["email_code"] }])
    }
    expect(w.pis.find((p) => p.id === "pi_me")).toBeTruthy()
  })
  it("the same changes pass with a strong session (email code); in an older account a phone session cannot save the profile at all", async () => {
    const w = phoneWorld()
    expect((await callWith(saveProfile, w, { phone: "+97333000000" }, phone())).statusCode).toBe(403)
    expect((await callWith(saveProfile, phoneWorld({ accountCreated: new Date(Date.now() - 30e3) }), { phone: "+97333000000" }, phone())).statusCode).toBe(200)
    expect((await callWith(saveProfile, w, { first_name: "Mallory" }, bearer("cus_me"))).statusCode).toBe(200)
    expect((await callWith(linkStart, w, { provider: "google", binding_hash: "a".repeat(64) }, bearer("cus_me"))).statusCode).toBe(200)
  })
  it("the sedra_amr claim is verified against the auth identity: a phone session claiming email_code is refused", async () => {
    const w = phoneWorld()
    const lying = bearer("cus_me", 0, "email_code", "authid_phone_cus_me")
    const r = await callWith(linkStart, w, { provider: "google", binding_hash: "a".repeat(64) }, lying)
    expect([r.statusCode, r.body.error.details.reason]).toEqual([403, "step_up_required"])
  })
  it("Google with an unproven (third-party) email is not a strong method", async () => {
    const w = world()
    w.pis.push({ id: "pi_g3", provider: "sedra_google", entity_id: "g-3p", auth_identity_id: "authid_g3", customer_id: "cus_me", user_metadata: { email: "me@outlook.com", email_verified: true, email_authoritative: false }, created_at: new Date() })
    const r = await callWith(linkStart, w, { provider: "google", binding_hash: "a".repeat(64) }, bearer("cus_me", 0, "google", "authid_g3"))
    expect([r.statusCode, r.body.error.details.reason]).toEqual([403, "step_up_required"])
  })
  it("history: a phone session on an older account is refused lists, profile, preferences, wishlist, cart and the export; a strong session is not", async () => {
    for (const [h, label] of [[listAddresses, "addresses"], [listOrders, "orders"], [exportData, "export"], [getProfile, "profile"], [listMethods, "sign-in methods"], [getPrefs, "preferences"], [getWishlist, "wishlist"]] as const) {
      const r = await callWith(h, phoneWorld(), undefined, phone())
      expect([label, r.statusCode, r.body?.error?.details?.reason]).toEqual([label, 403, "step_up_required"])
    }
    expect((await callWith(listAddresses, phoneWorld(), undefined, bearer("cus_me"))).statusCode).toBe(200)
  })
  it("a phone-FIRST account: an order placed after sign-up but before this session is hidden; one placed in this session is visible", async () => {
    const signUp = new Date(Date.now() - 3 * 864e5)
    const sessionStart = Math.floor(Date.now() / 1000) - 600
    const w = phoneWorld({ accountCreated: signUp, items: { order_old: new Date(Date.now() - 864e5), order_new: new Date(Date.now() - 60e3) } })
    const token = `Bearer ${jwt.sign({ actor_id: "cus_me", actor_type: "customer", auth_identity_id: "authid_phone_cus_me", sedra_amr: "phone", auth_time: sessionStart, sf_since: sessionStart }, "s".repeat(32))}`
    const old = await callWith(getOrder, w, undefined, token, { id: "order_old" })
    expect([old.statusCode, old.body?.error?.details?.reason]).toEqual([403, "step_up_required"])
    const fresh = await callWith(getOrder, w, undefined, token, { id: "order_new" })
    expect(fresh.body?.error?.details?.reason).not.toBe("step_up_required")
    const list = await callWith(listOrders, w, undefined, token)
    expect([list.statusCode, list.body.error.details.reason]).toEqual([403, "step_up_required"])
  })
  it("an account created in this phone session sees its own data", async () => {
    const w = phoneWorld({ accountCreated: new Date(Date.now() - 30e3) })
    expect((await callWith(listAddresses, w, undefined, bearer("cus_me", 0, "phone", "authid_phone_cus_me"))).statusCode).toBe(200)
  })
  it("a phone session can never request a link code, and every link path (web start, complete, email, app token) is refused", async () => {
    const w = phoneWorld()
    for (const [label, h, body] of [["email start", emailStart, { email: "x@gmail.com" }], ["web start", linkStart, { provider: "google", binding_hash: "a".repeat(64) }], ["web complete", linkComplete, { code: "sdr_lnk_" + "c".repeat(30), binding: "b".repeat(64) }], ["email verify", emailVerify, { email: "x@gmail.com", code: "123456" }], ["app google", addMethod, { provider: "google", id_token: "eyJ" + "x".repeat(30) }], ["app phone", addMethod, { provider: "phone", id_token: phoneToken("fb-q") }]] as const) {
      const r = await callWith(h, w, body, phone())
      expect([label, r.statusCode, r.body?.error?.details?.reason]).toEqual([label, 403, "step_up_required"])
    }
    expect(w.logs.join("\n")).not.toMatch(/code=/)
  })
})

describe("joins and concurrency", () => {
  it("the secondary-email join needs a PROVEN sign-in: a third-party Google address that is another account's verified secondary email does not join it", async () => {
    const w = world()
    w.pis.push({ id: "pi_sec", provider: "sedra_email", entity_id: "second@outlook.com", auth_identity_id: "ai_sec", customer_id: "cus_me", user_metadata: {} })
    const { POST: idToken } = require("../../../api/foulad/customer/auth/id-token/route")
    const r = await call(idToken, w.container, { provider: "google", id_token: jwt.sign({ iss: "https://accounts.google.com", aud: "ios-client", azp: "ios-client", email_verified: true, sub: "g-3rd", email: "second@outlook.com" }, pem, { algorithm: "RS256", keyid: "k", expiresIn: 300 }) }, null)
    expect(r.statusCode).toBe(200)
    expect(r.body.customer_id).not.toBe("cus_me")
    expect(created.customers).toHaveLength(1)
  })
  it("concurrent links of the same email to two accounts: exactly one succeeds", async () => {
    const w = world()
    const ident = (sub: string) => ({ provider: "sedra_email", subject: sub, email: "shared@gmail.com", emailVerified: true, emailAuthoritative: true, privateRelay: false })
    const results = await Promise.allSettled([linkIdentToCustomer(w.container, "cus_me", ident("shared@gmail.com")), linkIdentToCustomer(w.container, "cus_other", { ...ident("shared@gmail.com"), provider: "sedra_google", subject: "g-shared" })])
    expect(results.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"])
    const holders = new Set(w.pis.filter((p) => p.entity_id === "shared@gmail.com" || p.user_metadata?.email === "shared@gmail.com").map((p) => p.customer_id))
    expect(holders.size).toBe(1)
  })
})

describe("token refresh keeps the sign-in time and a phone session's window", () => {
  const { customerTokenRefresh } = require("../customer-token-refresh")
  const run = async (w: any, authorization: string) => {
    const req: any = { scope: w.container, headers: { authorization } }
    const res: any = { statusCode: 0, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this } }
    const next = jest.fn()
    await customerTokenRefresh(req, res, next)
    return { res, next }
  }
  it("re-mints with the same auth_time and sf_since, sedra_amr from the provider", async () => {
    const w = world()
    ;(w.container as any).resolve = ((orig: any) => (k: string) => (k === Modules.AUTH ? { ...orig(k), listAuthIdentities: async () => [{ id: "authid_phone", app_metadata: { customer_id: "cus_me" } }] } : orig(k)))(w.container.resolve)
    const old = `Bearer ${jwt.sign({ actor_id: "cus_me", actor_type: "customer", auth_identity_id: "authid_phone", auth_provider: "sedra_phone", sedra_amr: "email_code", auth_time: 1000, sf_since: 1000 }, "s".repeat(32))}`
    const { res, next } = await run(w, old)
    expect(next).not.toHaveBeenCalled()
    expect(jwt.decode(res.body.token)).toMatchObject({ auth_time: 1000, sf_since: 1000, sedra_amr: "phone" })
  })
  it("refuses a token whose auth identity is gone, stock tokens (no auth_time) included (B1: every customer token is checked before Medusa's refresh)", async () => {
    const w = world()
    ;(w.container as any).resolve = ((orig: any) => (k: string) => (k === Modules.AUTH ? { ...orig(k), listAuthIdentities: async () => [] } : orig(k)))(w.container.resolve)
    expect((await run(w, `Bearer ${jwt.sign({ actor_id: "cus_me", actor_type: "customer", auth_identity_id: "gone", auth_time: 5 }, "s".repeat(32))}`)).res.statusCode).toBe(401)
    expect((await run(w, `Bearer ${jwt.sign({ actor_id: "cus_me", actor_type: "customer", auth_identity_id: "x" }, "s".repeat(32))}`)).res.statusCode).toBe(401)
    expect((await run(w, `Bearer ${jwt.sign({ actor_id: "cus_me", actor_type: "user" }, "s".repeat(32))}`)).next).toHaveBeenCalled() // non-customer tokens still go to Medusa
  })
})
