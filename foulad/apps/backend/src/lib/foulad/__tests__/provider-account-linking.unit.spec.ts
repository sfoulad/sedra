/**
 * Provider identity linking policy (ADR foulad/docs/adr/0017-provider-identity-linking-policy.md), Google and Apple.
 *
 * The verified `sub` is the identity. A provider email is PROVEN only when verified AND the provider is authoritative
 * for it (Google: Gmail, or Workspace with `hd` equal to the domain; Apple: private relay, icloud.com, me.com, mac.com).
 * Only a proven email links a NEW sign-in to an EXISTING account, becomes a new account's email, auto-accepts
 * invitations, bootstraps a configured super admin or claims guest orders. Anything else links from a signed-in session.
 *
 * Runs the real route handlers (app Google and Apple sign-in, app identity linking, shopper id-token sign-in and
 * shopper sign-in-methods) and real token verification against a local signing key, with in-memory modules.
 */
import crypto from "crypto"
import jwt from "jsonwebtoken"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
jest.mock("jwks-rsa", () => () => ({ getSigningKey: (_kid: string, cb: any) => cb(null, { getPublicKey: () => publicKey.export({ type: "spki", format: "pem" }) }) }))
jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../media-library", () => ({ ingestImage: jest.fn() }))
jest.mock("../business-modules", () => ({ assertWithinLimit: async () => undefined, staffUsage: async () => ({ members: 0, pending: 0 }) }))
jest.mock("../actor", () => ({ actorFromUser: jest.fn(async (_c: any, id: string) => ({ type: "user", id, scopes: "*", platformAdmin: false, memberships: {}, vendorScopes: {} })) }))
const created = { users: [] as any[], customers: [] as any[], userRows: () => [] as any[] }
jest.mock("@medusajs/medusa/core-flows", () => ({
  createUsersWorkflow: () => ({ run: async ({ input }: any) => ({ result: input.users.map((u: any) => { const row = { id: `user_new_${created.users.length + 1}`, ...u }; created.users.push(row); return row }) }) }),
  createCustomersWorkflow: () => ({ run: async ({ input }: any) => ({ result: input.customersData.map((u: any) => { const row = { id: `cus_new_${created.customers.length + 1}`, ...u }; created.customers.push(row); return row }) }) }),
  updateUsersWorkflow: () => ({ run: async ({ input }: any) => { for (const u of input.updates) Object.assign(created.userRows().find((r: any) => r.id === u.id) ?? {}, u); return {} } }),
}))

import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { appleEmailAuthoritative, googleEmailAuthoritative, ilikeExact } from "../identity-policy"
import { userEmailProven, userForIdentity } from "../app-auth"
import { methodEmailProven, mintCustomerToken, signInIdentity } from "../customer-auth"
import { exchangeHandoff, startHandoff } from "../customers"
import { claimGuestOrders } from "../account-center"
import { POST as googleSignIn } from "../../../api/foulad/app/auth/google/route"
import { POST as appleSignIn } from "../../../api/foulad/app/auth/apple/route"
import { POST as linkRoute } from "../../../api/foulad/app/me/identities/[provider]/link/route"
import { POST as customerIdToken } from "../../../api/foulad/customer/auth/id-token/route"
import { POST as customerAddMethod } from "../../../api/foulad/customer/account/sign-in-methods/route"
import { POST as unlinkRoute } from "../../../api/foulad/app/me/identities/[provider]/unlink/route"
import { adminInviteEmailGuard } from "../admin-invite-guard"

// These fixtures have no database: the deletion marker lookup (real SQL, covered by the real-PostgreSQL account-deletion specs) is stubbed to "not deleted".
jest.mock("../account-deleted", () => ({ isAccountDeleted: async () => false, assertAccountActive: async () => undefined }))
// Legacy (opt-out) path: sign-in-first is the code default now (owner 2026-12-05), so these tests pin SEDRA_CUSTOMER_AUTH_V2=0.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

const IOS = "159424665790-ios.apps.googleusercontent.com"
const WEB = "159424665790-web.apps.googleusercontent.com"
const APPLE_APP = "one.sedra.app"
const NONCE = "bound-nonce-0123456789"
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string
const sign = (claims: Record<string, unknown>) => jwt.sign({ iss: "https://accounts.google.com", aud: IOS, azp: IOS, email_verified: true, ...claims }, pem, { algorithm: "RS256", keyid: "k1", expiresIn: 300 })
const webToken = (claims: Record<string, unknown>) => sign({ aud: WEB, azp: WEB, nonce: sha(NONCE), ...claims })
const appleToken = (claims: Record<string, unknown>) => jwt.sign({ iss: "https://appleid.apple.com", aud: APPLE_APP, nonce: sha(NONCE), email_verified: "true", ...claims }, pem, { algorithm: "RS256", keyid: "k1", expiresIn: 300 })

/** Filters like the module services: exact values, or { $ilike } (case-insensitive exact, wildcards escaped). */
const match = (row: any, f: Record<string, any>) => Object.entries(f).every(([k, v]) =>
  v && typeof v === "object" && "$ilike" in v ? String(row[k] ?? "").toLowerCase() === String(v.$ilike).replace(/\\([\\%_])/g, "$1").toLowerCase() : row[k] === v)

function world(opts: { users?: any[]; identities?: any[]; admins?: string[]; customers?: any[]; providerIdentities?: any[]; invitations?: any[]; orders?: any[]; sessions?: any[] } = {}) {
  created.users.length = 0; created.customers.length = 0
  const users = [...(opts.users ?? [])]
  const identities = [...(opts.identities ?? [])]
  const sessions: any[] = [...(opts.sessions ?? [])]
  const auditLogs: any[] = []
  const members: any[] = []
  const invitations = [...(opts.invitations ?? [])]
  const customers = [...(opts.customers ?? [])]
  const providerIdentities = [...(opts.providerIdentities ?? [])]
  const authIdentities: any[] = []
  const orders = [...(opts.orders ?? [])]
  const access = {
    listAppIdentities: async (f: any) => identities.filter((i) => match(i, f)),
    createAppIdentities: jest.fn(async (r: any) => { const row = { id: `idn_${identities.length + 1}`, created_at: new Date(), ...r }; identities.push(row); return row }),
    updateAppIdentities: async (r: any) => Object.assign(identities.find((i) => i.id === r.id), r),
    listInvitations: async (f: any) => invitations.filter((i) => match(i, f)),
    updateInvitations: async (r: any) => Object.assign(invitations.find((i) => i.id === r.id), r),
    createAppSessions: async (r: any) => { const row = { id: `ses_${sessions.length + 1}`, created_at: new Date(), revoked_at: null, ...r }; sessions.push(row); return row },
    listAppSessions: async (f: any) => sessions.filter((s) => match(s, f)).sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()),
    deleteAppIdentities: async (ids: string[]) => { for (const id of ids) identities.splice(identities.findIndex((i) => i.id === id), 1) },
  }
  const tenants = {
    listPlatformAdmins: async (f: any) => (opts.admins ?? []).filter((u) => u === f.user_id).map((u) => ({ user_id: u })), createPlatformAdmins: jest.fn(),
    listTenantMembers: async (f: any) => members.filter((m) => match(m, f)), createTenantMembers: async (r: any) => { members.push(r); return r }, updateTenantMembers: async () => ({}),
  }
  const userSvc = { listUsers: async (f: any) => [...users, ...created.users].filter((u) => match(u, f)) }
  created.userRows = () => [...users, ...created.users]
  const auth = {
    listProviderIdentities: async (f: any) => providerIdentities.filter((p) => p.provider === f.provider && p.entity_id === f.entity_id),
    retrieveAuthIdentity: async (id: string) => authIdentities.find((a) => a.id === id) ?? { id, app_metadata: { customer_id: providerIdentities.find((p) => p.auth_identity_id === id)?.customer_id } },
    createAuthIdentities: jest.fn(async (r: any) => { const a = { id: `authid_${authIdentities.length + 1}`, ...r }; authIdentities.push(a); for (const p of r.provider_identities) providerIdentities.push({ id: `pi_${providerIdentities.length + 1}`, ...p, auth_identity_id: a.id, customer_id: r.app_metadata.customer_id, created_at: new Date() }); return a }),
  }
  const customerSvc = { listCustomers: async (f: any) => [...customers, ...created.customers].filter((c) => match(c, f)) }
  const config = { projectConfig: { http: { jwtSecret: "s".repeat(32), jwtExpiresIn: "1d" } } }
  // PG raw: the sign-in methods of a customer, then the guest orders a claim would take (by proven email).
  const raw = jest.fn(async (sql: string, args: any[]) => {
    if (/sedra_proven_holder/.test(sql)) {
      const [except, e] = args
      const hit = providerIdentities.filter((p) => p.customer_id !== except && [...customers, ...created.customers].some((c) => c.id === p.customer_id && c.has_account)
        && ((p.provider === "sedra_email" && String(p.entity_id).toLowerCase() === e) || (String(p.user_metadata?.email ?? "").toLowerCase() === e && p.user_metadata?.email_authoritative === true)))
      return { rows: hit.slice(0, 1).map((p) => ({ customer_id: p.customer_id })) }
    }
    if (/from auth_identity/.test(sql)) return { rows: providerIdentities.filter((p) => p.customer_id === args[0]) }
    if (/from "order"/.test(sql)) return { rows: orders.filter((o) => args[0].includes(String(o.email).toLowerCase())) }
    return { rows: [] }
  })
  const updateOrders = jest.fn(async () => ({}))
  const container = {
    resolve: (k: string) => ({
      [APP_ACCESS_MODULE]: access, [TENANT_MODULE]: tenants, [Modules.USER]: userSvc, [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (r: any) => { auditLogs.push(r); return r }, listAuditLogs: async (f: any) => auditLogs.filter((a) => match(a, f)) },
      [Modules.AUTH]: auth, [Modules.CUSTOMER]: customerSvc, [ContainerRegistrationKeys.CONFIG_MODULE]: config, [ContainerRegistrationKeys.PG_CONNECTION]: { raw, transaction: async (fn: any) => fn({ raw: async () => ({ rows: [] }) }) },
      [Modules.ORDER]: { updateOrders }, logger: console,
    } as any)[k],
  }
  return { container, users, identities, sessions, auditLogs, access, auth, providerIdentities, invitations, members, updateOrders, tenants }
}

let seq = 0
async function call(handler: any, container: any, body: any, extra: Record<string, any> = {}) {
  const req: any = { scope: container, body, headers: { "x-forwarded-for": `10.0.${++seq % 250}.1`, ...(extra.headers ?? {}) }, path: `/t/${seq}`, params: extra.params ?? {}, query: {}, socket: {}, auth_context: extra.auth_context }
  const res: any = { statusCode: 200, headers: {}, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this }, setHeader(k: string, v: string) { this.headers[k] = v } }
  await handler(req, res)
  return res
}
const signIn = (container: any, id_token: string, nonce?: string) => call(googleSignIn, container, { id_token, ...(nonce ? { nonce } : {}), device_name: "test" })
const appleSignInCall = (container: any, identity_token: string) => call(appleSignIn, container, { identity_token, nonce: NONCE, device_name: "test" })
async function appBearer(w: ReturnType<typeof world>, userId: string) {
  const session = await w.access.createAppSessions({ user_id: userId, provider: "apple" })
  return `Bearer ${jwt.sign({ sub: userId, sid: session.id, typ: "foulad_app" }, process.env.APP_JWT_SECRET!, { algorithm: "HS256", issuer: "foulad-os", audience: "foulad-app", expiresIn: 60 })}`
}
/** A session from a STRONG sign-in (an email code: the fixture gives the account that method as authid_<id>). */
const customerBearer = (customerId: string, ageSeconds = 0) => `Bearer ${jwt.sign({ actor_id: customerId, actor_type: "customer", auth_identity_id: `authid_${customerId}`, sedra_amr: "email_code", auth_time: Math.floor(Date.now() / 1000) - ageSeconds }, "s".repeat(32))}`
/** A user whose own email Sedra saw proven (the sign-in marker). */
const provenUser = (id: string, email: string) => ({ id, email, metadata: { sedra_email_proven: email.toLowerCase() } })
/** A registered shopper whose email is proven by an email-code sign-in method. */
const provenShopper = (id: string, email: string) => ({ provider: "sedra_email", entity_id: email.toLowerCase(), auth_identity_id: `authid_${id}`, customer_id: id, user_metadata: {} })
const invite = (email: string, role = "owner") => ({ id: `inv_${email}`, email, status: "pending", tenant_id: "t_shop", role, vendor_id: null, expires_at: new Date(Date.now() + 864e5) })

const saved = { ...process.env }
beforeAll(() => {
  process.env.GOOGLE_AUDIENCES = `${IOS},${WEB}`
  process.env.GOOGLE_WEB_AUDIENCES = WEB
  process.env.APPLE_AUDIENCES = APPLE_APP
  process.env.APP_JWT_SECRET = "a".repeat(64)
  delete process.env.FOULAD_SUPERADMIN_EMAILS
})
afterAll(() => { process.env = saved })

describe("authoritative emails (identity-policy.ts)", () => {
  it("Google: Gmail and Googlemail when verified; Workspace only with hd equal to the domain", () => {
    expect(googleEmailAuthoritative("a@gmail.com", true, undefined)).toBe(true)
    expect(googleEmailAuthoritative("a@googlemail.com", true, undefined)).toBe(true)
    expect(googleEmailAuthoritative("a@gmail.com", false, undefined)).toBe(false)
    expect(googleEmailAuthoritative("a@shop.bh", true, "shop.bh")).toBe(true)
    expect(googleEmailAuthoritative("a@shop.bh", true, "SHOP.BH")).toBe(true)
    expect(googleEmailAuthoritative("a@shop.bh", true, "other.bh")).toBe(false)
    expect(googleEmailAuthoritative("a@outlook.com", true, undefined)).toBe(false)
    expect(googleEmailAuthoritative("a@gmail.com.evil.bh", true, undefined)).toBe(false)
    expect(googleEmailAuthoritative(null, true, undefined)).toBe(false)
  })
  it("Apple: private relay and icloud.com / me.com / mac.com when verified; never a third-party address", () => {
    expect(appleEmailAuthoritative("x1y2@privaterelay.appleid.com", true, true)).toBe(true)
    expect(appleEmailAuthoritative("x1y2@privaterelay.appleid.com", true, false)).toBe(true)
    expect(appleEmailAuthoritative("ali@icloud.com", true, false)).toBe(true)
    expect(appleEmailAuthoritative("ali@me.com", true, false)).toBe(true)
    expect(appleEmailAuthoritative("ali@mac.com", true, false)).toBe(true)
    expect(appleEmailAuthoritative("ali@icloud.com", false, false)).toBe(false)
    expect(appleEmailAuthoritative("ali@company.com", true, false)).toBe(false)
    expect(appleEmailAuthoritative("ali@company.com", true, true)).toBe(false)
    expect(appleEmailAuthoritative("ali@icloud.com.evil.bh", true, false)).toBe(false)
  })
  it("ilikeExact escapes wildcards", () => {
    expect(ilikeExact("a_b%c@x.com")).toBe("a\\_b\\%c@x.com")
  })
})

describe("Google, POST /sedra/app/auth/google: a NEW sub and an EXISTING account", () => {
  it("Gmail: links to the existing account (no new user)", async () => {
    const w = world({ users: [provenUser("u_owner", "owner@gmail.com")] })
    const r = await signIn(w.container, sign({ sub: "g-1", email: "owner@gmail.com" }))
    expect(r.statusCode).toBe(200)
    expect(created.users).toHaveLength(0)
    expect(w.identities).toEqual([expect.objectContaining({ provider: "google", subject: "g-1", user_id: "u_owner", email_verified: true })])
  })
  it("Workspace with hd equal to the domain: links", async () => {
    const w = world({ users: [provenUser("u_ws", "sara@shop.bh")] })
    const r = await signIn(w.container, sign({ sub: "g-2", email: "sara@shop.bh", hd: "shop.bh" }))
    expect(r.statusCode).toBe(200)
    expect(w.identities[0]).toMatchObject({ subject: "g-2", user_id: "u_ws" })
  })
  it("Workspace with a mismatched hd: 409 link_required, nothing created", async () => {
    const w = world({ users: [{ id: "u_ws", email: "sara@shop.bh" }] })
    const r = await signIn(w.container, sign({ sub: "g-3", email: "sara@shop.bh", hd: "other.bh" }))
    expect(r.statusCode).toBe(409)
    expect(r.body.error.details).toEqual({ reason: "link_required", cause: "email_not_authoritative", provider: "google" })
    expect([w.identities.length, created.users.length, w.sessions.length]).toEqual([0, 0, 0])
  })
  it("a non-authoritative domain and an existing account: 409 link_required with the My Profile message in en/ar; nothing created", async () => {
    const w = world({ users: [{ id: "u_out", email: "ali@outlook.com" }] })
    const r = await signIn(w.container, sign({ sub: "g-4", email: "ali@outlook.com" }))
    expect(r.statusCode).toBe(409)
    expect(r.body.error.message).toBe("A Sedra account already uses this email. Sign in with your usual method, then add Google from My Profile.")
    expect(r.body.error.user_message).toEqual({ en: r.body.error.message, ar: expect.stringContaining("ملفي الشخصي") })
    expect([w.identities.length, created.users.length, w.sessions.length]).toEqual([0, 0, 0])
  })
  it("existing account with a different case (Ali@Outlook.com): still link_required, no duplicate", async () => {
    const w = world({ users: [{ id: "u_out", email: "Ali@Outlook.com" }] })
    const r = await signIn(w.container, sign({ sub: "g-4b", email: "ali@outlook.com" }))
    expect(r.statusCode).toBe(409)
    expect(created.users).toHaveLength(0)
  })
  it("Gmail with a different stored case (Owner@Gmail.com): links, no duplicate", async () => {
    const w = world({ users: [provenUser("u_owner", "Owner@Gmail.com")] })
    const r = await signIn(w.container, sign({ sub: "g-1b", email: "owner@gmail.com" }))
    expect(r.statusCode).toBe(200)
    expect(created.users).toHaveLength(0)
    expect(w.identities[0].user_id).toBe("u_owner")
  })
  it("a non-authoritative domain and NO account: a new account with a placeholder email (the third-party email stays on the identity, unproven)", async () => {
    const w = world()
    const r = await signIn(w.container, sign({ sub: "g-5", email: "new@outlook.com", name: "New Person" }))
    expect(r.statusCode).toBe(200)
    expect(created.users).toEqual([expect.objectContaining({ email: expect.stringMatching(/^google\.[0-9a-f]{16}@users\.sedra\.invalid$/), first_name: "New", last_name: "Person" })])
    expect(w.identities[0]).toMatchObject({ subject: "g-5", email: "new@outlook.com", email_verified: false })
  })
  it("a Gmail account with NO account: a new account with its email", async () => {
    const w = world()
    await signIn(w.container, sign({ sub: "g-5b", email: "new@gmail.com" }))
    expect(created.users[0].email).toBe("new@gmail.com")
  })
  it("a known sub signs in to its own user whatever the email now says", async () => {
    const w = world({ users: [{ id: "u_me", email: "me@gmail.com" }, { id: "u_other", email: "changed@outlook.com" }], identities: [{ id: "idn_1", provider: "google", subject: "g-6", user_id: "u_me", email: "me@gmail.com" }] })
    const r = await signIn(w.container, sign({ sub: "g-6", email: "changed@outlook.com" }))
    expect(r.statusCode).toBe(200)
    expect(w.sessions[0]).toMatchObject({ user_id: "u_me" })
    expect(created.users).toHaveLength(0)
  })
  it("a platform administrator is never auto-linked, even from Gmail (unchanged)", async () => {
    const w = world({ users: [provenUser("u_admin", "boss@gmail.com")], admins: ["u_admin"] })
    const r = await signIn(w.container, sign({ sub: "g-7", email: "boss@gmail.com" }))
    expect(r.statusCode).toBe(409)
    expect(r.body.error.details).toEqual({ reason: "link_required" })
    expect(w.identities).toHaveLength(0)
  })
  it("an unverified email never links (unchanged)", async () => {
    const w = world({ users: [{ id: "u_owner", email: "owner@gmail.com" }] })
    const r = await signIn(w.container, sign({ sub: "g-8", email: "owner@gmail.com", email_verified: false }))
    expect(r.statusCode).toBe(200)
    expect(w.identities[0].user_id).not.toBe("u_owner")
    expect(created.users[0].email).toMatch(/@users\.sedra\.invalid$/)
  })
  it("iOS and web audiences follow the same policy", async () => {
    for (const [label, token, nonce] of [["ios", sign({ sub: "g-9", email: "ali@outlook.com" }), undefined], ["web", webToken({ sub: "g-9", email: "ali@outlook.com" }), NONCE]] as const) {
      const w = world({ users: [{ id: "u_out", email: "ali@outlook.com" }] })
      const r = await signIn(w.container, token, nonce)
      expect([label, r.statusCode, r.body.error?.details?.cause]).toEqual([label, 409, "email_not_authoritative"])
    }
    for (const [label, token, nonce] of [["ios", sign({ sub: "g-10", email: "x@gmail.com" }), undefined], ["web", webToken({ sub: "g-10", email: "x@gmail.com" }), NONCE]] as const) {
      const w = world({ users: [provenUser("u_x", "x@gmail.com")] })
      const r = await signIn(w.container, token, nonce)
      expect([label, r.statusCode, w.identities[0]?.user_id]).toEqual([label, 200, "u_x"])
    }
  })
})

describe("Review finding 1: a non-authoritative email grants nothing by email", () => {
  it("does not auto-accept an invitation; the real owner's later email-code sign-in gets their own account and the invitation", async () => {
    const w = world({ invitations: [invite("victim@company.com")] })
    const r = await signIn(w.container, sign({ sub: "g-attacker", email: "victim@company.com" }))
    expect(r.statusCode).toBe(200)
    const attacker = w.sessions[0].user_id
    expect(w.invitations[0].status).toBe("pending")
    expect(w.members).toHaveLength(0)
    expect(created.users[0].email).toMatch(/@users\.sedra\.invalid$/)
    // The real owner signs in with an email code (the code proves the address).
    const owner = await userForIdentity(w.container, { provider: "email", subject: "victim@company.com", email: "victim@company.com", emailVerified: true, emailAuthoritative: true, privateRelay: false })
    expect(owner).not.toBe(attacker)
    expect(w.invitations[0]).toMatchObject({ status: "accepted", accepted_by: owner })
    expect(w.members).toEqual([expect.objectContaining({ actor_id: owner, role: "owner" })])
  })
  it("a Gmail sign-in still auto-accepts its invitation", async () => {
    const w = world({ invitations: [invite("staff@gmail.com", "operator")] })
    await signIn(w.container, sign({ sub: "g-staff", email: "staff@gmail.com" }))
    expect(w.invitations[0].status).toBe("accepted")
  })
  it("never bootstraps a configured super admin from a non-authoritative email", async () => {
    process.env.FOULAD_SUPERADMIN_EMAILS = "root@company.com"
    try {
      const w = world()
      await signIn(w.container, sign({ sub: "g-root", email: "root@company.com" }))
      expect((w.container.resolve(TENANT_MODULE) as any).createPlatformAdmins).not.toHaveBeenCalled()
    } finally { delete process.env.FOULAD_SUPERADMIN_EMAILS }
  })
  it("pending invitations are listed only for a proven user email (userEmailProven)", async () => {
    const w = world({ identities: [{ id: "i1", user_id: "u_legacy", provider: "google", email: "victim@company.com", email_verified: false }, { id: "i2", user_id: "u_ok", provider: "google", email: "ok@gmail.com", email_verified: true }] })
    expect(await userEmailProven(w.container, { id: "u_legacy", email: "victim@company.com" })).toBeNull()
    expect(await userEmailProven(w.container, { id: "u_ok", email: "OK@gmail.com" })).toBe("ok@gmail.com")
    expect(await userEmailProven(w.container, { id: "u_x", email: "google.abc@users.sedra.invalid" })).toBeNull()
  })
})

describe("Apple, POST /sedra/app/auth/apple: the same policy", () => {
  it("a private relay address (Hide My Email) links to the account created with it; boolean and string claims both work", async () => {
    for (const flag of [true, "true"]) {
      const w = world({ users: [provenUser("u_relay", "x1y2@privaterelay.appleid.com")] })
      const r = await appleSignInCall(w.container, appleToken({ sub: "a-1", email: "x1y2@privaterelay.appleid.com", is_private_email: flag, email_verified: flag }))
      expect(r.statusCode).toBe(200)
      expect(w.identities[0]).toMatchObject({ user_id: "u_relay", is_private_relay: true, email_verified: true })
      expect(created.users).toHaveLength(0)
    }
  })
  it("a relay address with no account: a new account with the relay address", async () => {
    const w = world()
    const r = await appleSignInCall(w.container, appleToken({ sub: "a-2", email: "zz9@privaterelay.appleid.com", is_private_email: true }))
    expect(r.statusCode).toBe(200)
    expect(created.users[0].email).toBe("zz9@privaterelay.appleid.com")
  })
  it("icloud.com is authoritative: links (also with a different stored case)", async () => {
    const w = world({ users: [provenUser("u_ic", "Ali@iCloud.com")] })
    const r = await appleSignInCall(w.container, appleToken({ sub: "a-3", email: "ali@icloud.com" }))
    expect(r.statusCode).toBe(200)
    expect(w.identities[0].user_id).toBe("u_ic")
    expect(created.users).toHaveLength(0)
  })
  it("a third-party email on an Apple Account and an existing account: 409 link_required, nothing created", async () => {
    const w = world({ users: [{ id: "u_co", email: "ali@company.com" }] })
    const r = await appleSignInCall(w.container, appleToken({ sub: "a-4", email: "ali@company.com" }))
    expect(r.statusCode).toBe(409)
    expect(r.body.error.details).toEqual({ reason: "link_required", cause: "email_not_authoritative", provider: "apple" })
    expect(r.body.error.message).toMatch(/add Apple from My Profile/)
    expect([w.identities.length, created.users.length, w.sessions.length]).toEqual([0, 0, 0])
  })
  it("a third-party Apple email: no invitation auto-accept, placeholder account email", async () => {
    const w = world({ invitations: [invite("ali@company.com")] })
    const r = await appleSignInCall(w.container, appleToken({ sub: "a-5", email: "ali@company.com" }))
    expect(r.statusCode).toBe(200)
    expect(w.invitations[0].status).toBe("pending")
    expect(created.users[0].email).toMatch(/^apple\.[0-9a-f]{16}@users\.sedra\.invalid$/)
  })
  it("a known sub signs in with a changed email or with no email at all (Apple omits it later)", async () => {
    const w = world({ users: [{ id: "u_me", email: "me@icloud.com" }, { id: "u_co", email: "other@company.com" }], identities: [{ id: "idn_a", provider: "apple", subject: "a-6", user_id: "u_me", email: "me@icloud.com" }] })
    expect((await appleSignInCall(w.container, appleToken({ sub: "a-6", email: "other@company.com" }))).statusCode).toBe(200)
    expect((await appleSignInCall(w.container, appleToken({ sub: "a-6", email: undefined, email_verified: undefined }))).statusCode).toBe(200)
    expect(w.sessions.map((s) => s.user_id)).toEqual(["u_me", "u_me"])
    expect(created.users).toHaveLength(0)
  })
  it("a platform administrator is never auto-linked from an iCloud address", async () => {
    const w = world({ users: [provenUser("u_admin", "boss@icloud.com")], admins: ["u_admin"] })
    const r = await appleSignInCall(w.container, appleToken({ sub: "a-7", email: "boss@icloud.com" }))
    expect(r.statusCode).toBe(409)
    expect(r.body.error.details).toEqual({ reason: "link_required" })
  })
})

describe("Linking from a signed-in session (POST /sedra/app/me/identities/{provider}/link)", () => {
  it("Google with a non-authoritative email: links, audited, and then signs straight in", async () => {
    const w = world({ users: [{ id: "u_out", email: "ali@outlook.com" }], identities: [{ id: "idn_apple", provider: "apple", subject: "a-1", user_id: "u_out" }] })
    const token = sign({ sub: "g-11", email: "ali@outlook.com" })
    const r = await call(linkRoute, w.container, { id_token: token }, { params: { provider: "google" }, headers: { authorization: await appBearer(w, "u_out") } })
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({ already_linked: false, identity: { provider: "google", email: "ali@outlook.com", email_verified: false } })
    expect(w.auditLogs).toEqual([expect.objectContaining({ capability: "me.identities.link", actor_id: "u_out", action_class: "sensitive" })])
    expect((await signIn(w.container, token)).statusCode).toBe(200)
    expect(w.sessions.at(-1)).toMatchObject({ user_id: "u_out", provider: "google" })
    expect(created.users).toHaveLength(0)
  })
  it("Apple with a third-party email: links, audited", async () => {
    const w = world({ users: [{ id: "u_co", email: "ali@company.com" }] })
    const r = await call(linkRoute, w.container, { identity_token: appleToken({ sub: "a-11", email: "ali@company.com" }), nonce: NONCE }, { params: { provider: "apple" }, headers: { authorization: await appBearer(w, "u_co") } })
    expect(r.statusCode).toBe(200)
    expect(w.identities.find((i) => i.subject === "a-11")).toMatchObject({ user_id: "u_co" })
    expect(w.auditLogs).toEqual([expect.objectContaining({ capability: "me.identities.link" })])
  })
  it("refuses (and audits) a sign-in already linked to another user, for Google and Apple", async () => {
    for (const [provider, body] of [["google", { id_token: sign({ sub: "g-12", email: "a@outlook.com" }) }], ["apple", { identity_token: appleToken({ sub: "a-12", email: "a@company.com" }), nonce: NONCE }]] as const) {
      const w = world({ users: [{ id: "u_a", email: "a@outlook.com" }], identities: [{ id: "idn_x", provider, subject: provider === "google" ? "g-12" : "a-12", user_id: "u_b" }] })
      const r = await call(linkRoute, w.container, body, { params: { provider }, headers: { authorization: await appBearer(w, "u_a") } })
      expect([provider, r.statusCode, r.body.error.details]).toEqual([provider, 409, { reason: "identity_in_use" }])
      expect(w.auditLogs).toEqual([expect.objectContaining({ capability: "me.identities.link_refused" })])
    }
  })
})

describe("Shopper accounts (POST /sedra/customer/auth/id-token): the same policy", () => {
  it("Gmail links to the registered customer, case-insensitively (no duplicate)", async () => {
    const w = world({ customers: [{ id: "cus_1", email: "Shopper@Gmail.com", has_account: true }], providerIdentities: [provenShopper("cus_1", "shopper@gmail.com")] })
    const r = await call(customerIdToken, w.container, { provider: "google", id_token: sign({ sub: "g-20", email: "shopper@gmail.com" }) })
    expect(r.statusCode).toBe(200)
    expect(r.body.customer_id).toBe("cus_1")
    expect(created.customers).toHaveLength(0)
  })
  it("a non-authoritative email with a registered customer (any case): 409 link_required, nothing created", async () => {
    const w = world({ customers: [{ id: "cus_2", email: "Shopper@Outlook.com", has_account: true }] })
    const r = await call(customerIdToken, w.container, { provider: "google", id_token: sign({ sub: "g-21", email: "shopper@outlook.com" }) })
    expect(r.statusCode).toBe(409)
    expect(r.body.error.details).toEqual({ reason: "link_required", cause: "email_not_authoritative", provider: "google" })
    expect(created.customers).toHaveLength(0)
    expect(w.auth.createAuthIdentities).not.toHaveBeenCalled()
  })
  it("a non-authoritative email and no customer: a new customer with a placeholder email; the method records email_authoritative=false", async () => {
    const w = world()
    const r = await call(customerIdToken, w.container, { provider: "google", id_token: sign({ sub: "g-22", email: "new@outlook.com" }) })
    expect(r.statusCode).toBe(200)
    expect(created.customers[0].email).toMatch(/^sedra_google\.[0-9a-f]{16}@customers\.sedra\.invalid$/)
    expect(w.providerIdentities[0].user_metadata).toMatchObject({ email: "new@outlook.com", email_verified: true, email_authoritative: false })
  })
  it("Apple: a relay address and an iCloud address link; a third-party Apple email is refused", async () => {
    let w = world({ customers: [{ id: "cus_r", email: "r1@privaterelay.appleid.com", has_account: true }], providerIdentities: [provenShopper("cus_r", "r1@privaterelay.appleid.com")] })
    expect((await call(customerIdToken, w.container, { provider: "apple", id_token: appleToken({ sub: "a-20", email: "r1@privaterelay.appleid.com", is_private_email: "true" }), nonce: NONCE })).body.customer_id).toBe("cus_r")
    w = world({ customers: [{ id: "cus_i", email: "ali@icloud.com", has_account: true }], providerIdentities: [provenShopper("cus_i", "ali@icloud.com")] })
    expect((await call(customerIdToken, w.container, { provider: "apple", id_token: appleToken({ sub: "a-21", email: "ali@icloud.com" }), nonce: NONCE })).body.customer_id).toBe("cus_i")
    w = world({ customers: [{ id: "cus_c", email: "ali@company.com", has_account: true }] })
    const r = await call(customerIdToken, w.container, { provider: "apple", id_token: appleToken({ sub: "a-22", email: "ali@company.com" }), nonce: NONCE })
    expect(r.statusCode).toBe(409)
    expect(created.customers).toHaveLength(0)
  })
  it("a known sub signs in to its customer whatever the email", async () => {
    const w = world({ customers: [{ id: "cus_3", email: "other@outlook.com", has_account: true }], providerIdentities: [{ provider: "sedra_google", entity_id: "g-23", auth_identity_id: "authid_x", customer_id: "cus_9" }] })
    const r = await call(customerIdToken, w.container, { provider: "google", id_token: sign({ sub: "g-23", email: "other@outlook.com" }) })
    expect(r.body.customer_id).toBe("cus_9")
  })
})

describe("Review finding 2: guest-order claims need a proven email", () => {
  it("methodEmailProven: new rows by email_authoritative; legacy rows by the same rules", () => {
    expect(methodEmailProven({ provider: "sedra_google", user_metadata: { email: "a@outlook.com", email_verified: true, email_authoritative: false } })).toBe(false)
    expect(methodEmailProven({ provider: "sedra_google", user_metadata: { email: "a@outlook.com", email_verified: true } })).toBe(false)
    expect(methodEmailProven({ provider: "sedra_google", user_metadata: { email: "a@gmail.com", email_verified: true } })).toBe(true)
    expect(methodEmailProven({ provider: "sedra_apple", user_metadata: { email: "a@company.com", email_verified: true } })).toBe(false)
    expect(methodEmailProven({ provider: "sedra_apple", user_metadata: { email: "a@icloud.com", email_verified: "true" } })).toBe(true)
    expect(methodEmailProven({ provider: "sedra_email", entity_id: "a@x.com", user_metadata: {} })).toBe(true)
    expect(methodEmailProven({ provider: "emailpass", entity_id: "a@x.com", user_metadata: {} })).toBe(false)
  })
  it("a customer signed in through a non-authoritative Google or Apple email claims nothing; a Gmail one claims its orders", async () => {
    for (const [provider, email] of [["sedra_google", "victim@company.com"], ["sedra_apple", "victim@company.com"]]) {
      const w = world({ providerIdentities: [{ id: "pi1", provider, entity_id: "s", customer_id: "cus_a", user_metadata: { email, email_verified: true, email_authoritative: false } }], orders: [{ id: "order_1", email }] })
      const r = await claimGuestOrders(w.container, "cus_a")
      expect([provider, r.claimed]).toEqual([provider, 0])
      expect(w.updateOrders).not.toHaveBeenCalled()
    }
    const w = world({ providerIdentities: [{ id: "pi1", provider: "sedra_google", entity_id: "s", customer_id: "cus_b", user_metadata: { email: "me@gmail.com", email_verified: true, email_authoritative: true } }], orders: [{ id: "order_2", email: "Me@Gmail.com" }] })
    expect((await claimGuestOrders(w.container, "cus_b")).claimed).toBe(1)
  })
})

describe("Review finding 6: shopper sign-in-methods POST needs a recent sign-in and is audited", () => {
  it("refuses a session older than 10 minutes", async () => {
    const w = world({ customers: [{ id: "cus_s", email: "s@outlook.com", has_account: true }], providerIdentities: [provenShopper("cus_s", "s.code@example.com")] })
    const r = await call(customerAddMethod, w.container, { provider: "google", id_token: sign({ sub: "g-30", email: "s@outlook.com" }) }, { auth_context: { actor_type: "customer", actor_id: "cus_s" }, headers: { authorization: customerBearer("cus_s", 11 * 60) } })
    expect(r.statusCode).toBe(403)
    expect(r.body.error.details).toMatchObject({ reason: "recent_auth_required" })
    expect(w.auth.createAuthIdentities).not.toHaveBeenCalled()
  })
  it("links within 10 minutes (a non-authoritative email too), audited; refuses another account's method, audited", async () => {
    const w = world({ customers: [{ id: "cus_s", email: "s@outlook.com", has_account: true }], providerIdentities: [provenShopper("cus_s", "s.code@example.com"), { provider: "sedra_apple", entity_id: "a-31", auth_identity_id: "authid_o", customer_id: "cus_other" }] })
    const ok = await call(customerAddMethod, w.container, { provider: "google", id_token: sign({ sub: "g-31", email: "s@outlook.com" }) }, { auth_context: { actor_type: "customer", actor_id: "cus_s" }, headers: { authorization: customerBearer("cus_s") } })
    expect(ok.statusCode).toBe(200)
    expect(w.providerIdentities.find((p) => p.entity_id === "g-31")).toMatchObject({ customer_id: "cus_s" })
    const refused = await call(customerAddMethod, w.container, { provider: "apple", id_token: appleToken({ sub: "a-31", email: "s@company.com" }), nonce: NONCE }, { auth_context: { actor_type: "customer", actor_id: "cus_s" }, headers: { authorization: customerBearer("cus_s") } })
    expect(refused.statusCode).toBe(409)
    expect(w.auditLogs.map((a) => [a.capability, a.actor_type, a.actor_id])).toEqual([["customer.sign_in_methods.link", "customer", "cus_s"], ["customer.sign_in_methods.link_refused", "customer", "cus_s"]])
  })
})

describe("Security review F1 and re-review 3: a shopper account registered with an unproven email is never joined, gets no guest orders, and does not lock out the address's owner", () => {
  // The stock email-and-password registration proves nothing: an attacker can register the victim's address first.
  const trap = () => world({
    customers: [{ id: "cus_trap", email: "victim@gmail.com", has_account: true }],
    providerIdentities: [{ provider: "emailpass", entity_id: "victim@gmail.com", auth_identity_id: "authid_trap", customer_id: "cus_trap", user_metadata: {} }],
    orders: [{ id: "order_guest", email: "victim@gmail.com" }],
  })
  it("the victim's Gmail sign-in does not join the password-registered account: the victim gets their own account (placeholder email), recorded for support", async () => {
    const w = trap()
    const r = await call(customerIdToken, w.container, { provider: "google", id_token: sign({ sub: "g-victim", email: "victim@gmail.com" }) })
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({ customer_id: "cus_new_1", email_conflict: true })
    expect(created.customers[0]).toMatchObject({ email: expect.stringMatching(/^sedra_google\.[0-9a-f]{16}@customers\.sedra\.invalid$/), metadata: expect.objectContaining({ sedra_email_conflict: true }) })
    // The squatter's account is untouched and gets no new method.
    expect(w.providerIdentities.filter((p) => p.customer_id === "cus_trap").map((p) => p.provider)).toEqual(["emailpass"])
    expect(w.auditLogs).toEqual([expect.objectContaining({ capability: "customer.account.email_conflict", actor_id: "cus_new_1", result_summary: { unproven_account_id: "cus_trap", new_account_id: "cus_new_1" } })])
    // The victim's guest orders follow the proven method; the squatter claims none.
    expect((await claimGuestOrders(w.container, "cus_new_1")).claimed).toBe(1)
    expect((await claimGuestOrders(w.container, "cus_trap")).claimed).toBe(0)
    // The next sign-in reaches the same account (known sub), no further conflict record.
    const again = await call(customerIdToken, w.container, { provider: "google", id_token: sign({ sub: "g-victim", email: "victim@gmail.com" }) })
    expect([again.body.customer_id, again.body.email_conflict, created.customers.length]).toEqual(["cus_new_1", undefined, 1])
  })
  it("a second proven method of the victim (email code after Google) joins the victim's own account, never the squatter's, and creates no second placeholder", async () => {
    const w = trap()
    const first = await call(customerIdToken, w.container, { provider: "google", id_token: sign({ sub: "g-victim", email: "victim@gmail.com" }) })
    expect(first.body.customer_id).toBe("cus_new_1")
    const viaCode = await signInIdentity(w.container, { provider: "sedra_email", subject: "victim@gmail.com", email: "victim@gmail.com", emailVerified: true, emailAuthoritative: true, privateRelay: false })
    expect(viaCode).toMatchObject({ customer_id: "cus_new_1" })
    expect((viaCode as any).email_conflict).toBeUndefined()
    expect(created.customers).toHaveLength(1)
    expect(w.providerIdentities.filter((p) => p.customer_id === "cus_trap").map((p) => p.provider)).toEqual(["emailpass"])
    expect(w.providerIdentities.filter((p) => p.customer_id === "cus_new_1").map((p) => p.provider).sort()).toEqual(["sedra_email", "sedra_google"])
    expect(w.auditLogs.filter((a) => a.capability === "customer.account.email_conflict")).toHaveLength(1)
  })
  it("the victim's Apple (iCloud) sign-in is handled the same way", async () => {
    const w = world({ customers: [{ id: "cus_trap", email: "victim@icloud.com", has_account: true }], providerIdentities: [{ provider: "emailpass", entity_id: "victim@icloud.com", auth_identity_id: "a", customer_id: "cus_trap", user_metadata: {} }] })
    const r = await call(customerIdToken, w.container, { provider: "apple", id_token: appleToken({ sub: "a-victim", email: "victim@icloud.com" }), nonce: NONCE })
    expect([r.statusCode, r.body.customer_id, r.body.email_conflict]).toEqual([200, "cus_new_1", true])
  })
  it("an UNPROVEN email at the squatted address still gets 409 (no account is created for it)", async () => {
    const w = world({ customers: [{ id: "cus_trap", email: "victim@company.com", has_account: true }], providerIdentities: [{ provider: "emailpass", entity_id: "victim@company.com", auth_identity_id: "a", customer_id: "cus_trap", user_metadata: {} }] })
    const r = await call(customerIdToken, w.container, { provider: "google", id_token: sign({ sub: "g-x", email: "victim@company.com" }) })
    expect(r.statusCode).toBe(409)
    expect(created.customers).toHaveLength(0)
  })
  it("the password-registered account claims no guest orders", async () => {
    const w = trap()
    expect((await claimGuestOrders(w.container, "cus_trap")).claimed).toBe(0)
    expect(w.updateOrders).not.toHaveBeenCalled()
  })
  it("an account whose email an email code proved is still joined", async () => {
    const w = world({ customers: [{ id: "cus_ok", email: "me@gmail.com", has_account: true }], providerIdentities: [provenShopper("cus_ok", "me@gmail.com")] })
    const r = await call(customerIdToken, w.container, { provider: "google", id_token: sign({ sub: "g-me", email: "me@gmail.com" }) })
    expect(r.body.customer_id).toBe("cus_ok")
  })
})

describe("Security review F2: merchant accounts created before the policy with an unproven email", () => {
  // Before the policy, an attacker's Google account on victim@company.com created a user with that email.
  const legacy = () => world({
    users: [{ id: "u_attacker", email: "victim@company.com" }],
    identities: [{ id: "idn_att", provider: "google", subject: "g-att", user_id: "u_attacker", email: "victim@company.com", email_verified: true }],
    invitations: [invite("victim@company.com")],
  })
  it("invitations to that email are neither listed nor auto-accepted in the attacker's account", async () => {
    const w = legacy()
    expect(await userEmailProven(w.container, w.users[0])).toBeNull()
    const r = await signIn(w.container, sign({ sub: "g-att", email: "victim@company.com" }))
    expect(r.statusCode).toBe(200)
    expect(w.invitations[0].status).toBe("pending")
    expect(w.members).toHaveLength(0)
  })
  it("the real owner's proven sign-in (email code) is not joined to the attacker's account", async () => {
    const w = legacy()
    await expect(userForIdentity(w.container, { provider: "email", subject: "victim@company.com", email: "victim@company.com", emailVerified: true, emailAuthoritative: true, privateRelay: false })).rejects.toMatchObject({ details: { reason: "link_required" } })
    expect(w.identities).toHaveLength(1)
    expect(w.invitations[0].status).toBe("pending")
  })
  it("pre-policy rows are judged by the domain rules: Gmail, iCloud and email-code rows prove; a Workspace row proves after the next Workspace sign-in", async () => {
    const w = world({
      users: [{ id: "u_g", email: "a@gmail.com" }, { id: "u_i", email: "b@icloud.com" }, { id: "u_e", email: "c@co.bh" }, { id: "u_ws", email: "d@shop.bh" }],
      identities: [
        { id: "1", provider: "google", user_id: "u_g", email: "a@gmail.com", email_verified: true },
        { id: "2", provider: "apple", user_id: "u_i", email: "b@icloud.com", email_verified: true },
        { id: "3", provider: "email", user_id: "u_e", email: "c@co.bh", email_verified: true },
        { id: "4", provider: "google", subject: "g-ws", user_id: "u_ws", email: "d@shop.bh", email_verified: true },
      ],
    })
    expect(await Promise.all(w.users.map((u) => userEmailProven(w.container, u)))).toEqual(["a@gmail.com", "b@icloud.com", "c@co.bh", null])
    await signIn(w.container, sign({ sub: "g-ws", email: "d@shop.bh", hd: "shop.bh" }))
    expect(w.users[3].metadata).toEqual({ sedra_email_proven: "d@shop.bh", sedra_email_proven_at: expect.any(String) })
    expect(await userEmailProven(w.container, w.users[3])).toBe("d@shop.bh")
  })
  it("an account created by a proven sign-in carries the marker", async () => {
    const w = world()
    await signIn(w.container, sign({ sub: "g-new", email: "new@gmail.com" }))
    expect(created.users[0].metadata).toEqual({ sedra_email_proven: "new@gmail.com", sedra_email_proven_at: expect.any(String) })
  })
})

describe("Security review F5: a platform administrator's account answers like any other to an unproven email", () => {
  it("same 409 body as for a non-admin account", async () => {
    const a = world({ users: [provenUser("u_admin", "boss@company.com")], admins: ["u_admin"] })
    const b = world({ users: [provenUser("u_user", "boss@company.com")] })
    const ra = await signIn(a.container, sign({ sub: "g-x", email: "boss@company.com" }))
    const rb = await signIn(b.container, sign({ sub: "g-x", email: "boss@company.com" }))
    expect([ra.statusCode, ra.body]).toEqual([rb.statusCode, rb.body])
  })
})

describe("Security review F3: recent sign-in uses auth_time, which refreshes and the store handoff do not renew", () => {
  it("Sedra customer tokens carry auth_time", () => {
    const w = world()
    const { token } = mintCustomerToken(w.container, "cus_1", "authid_1", "sedra_google")
    const claims = jwt.decode(token) as any
    expect(Math.abs(claims.auth_time - Date.now() / 1000)).toBeLessThan(5)
  })
  it("a token without auth_time (stock refresh) is not a recent sign-in, even with a fresh iat", async () => {
    const w = world({ customers: [{ id: "cus_s", email: "s@outlook.com", has_account: true }], providerIdentities: [provenShopper("cus_s", "s.code@example.com")] })
    const refreshed = `Bearer ${jwt.sign({ actor_id: "cus_s", actor_type: "customer", auth_identity_id: "authid_s" }, "s".repeat(32))}`
    const r = await call(customerAddMethod, w.container, { provider: "google", id_token: sign({ sub: "g-40", email: "s@outlook.com" }) }, { auth_context: { actor_type: "customer", actor_id: "cus_s" }, headers: { authorization: refreshed } })
    expect(r.statusCode).toBe(403)
    expect(r.body.error.details).toMatchObject({ reason: "recent_auth_required" })
  })
  it("the store handoff carries the original auth_time unchanged", async () => {
    const w = world()
    const challenge = crypto.createHash("sha256").update("v".repeat(43)).digest("base64url")
    const authTime = Math.floor(Date.now() / 1000) - 3600
    ;(w.auth as any).retrieveAuthIdentity = async () => ({ id: "authid_h", app_metadata: { customer_id: "cus_h" }, provider_identities: [] })
    ;(w.container as any).resolve = ((orig) => (k: string) => (k === "foulad_website" ? { listDomains: async () => [] } : orig(k)))(w.container.resolve)
    const { code } = await startHandoff(w.container, { actor_id: "cus_h", auth_identity_id: "authid_h" }, "localhost", challenge, authTime, null, `Bearer ${jwt.sign({ auth_identity_id: "authid_h" }, "t")}`)
    const out = await exchangeHandoff(w.container, "local", code, "v".repeat(43), "localhost")
    expect((jwt.decode(out.token) as any).auth_time).toBe(authTime)
  })
})

describe("Security review F6: non-ASCII addresses are never proven or matched", () => {
  it("a Kelvin-sign lookalike of an existing Gmail address neither links nor becomes an account email", async () => {
    const w = world({ users: [provenUser("u_k", "kate@gmail.com")] })
    const r = await signIn(w.container, sign({ sub: "g-k", email: "Kate@gmail.com" }))
    expect(r.statusCode).toBe(200)
    expect(w.identities[0].user_id).not.toBe("u_k")
    expect(created.users[0].email).toMatch(/@users\.sedra\.invalid$/)
  })
})

describe("Accounts created by a trusted server path (operator, admin invitation, seed) keep their email", () => {
  const old = new Date(Date.now() - 864e5)
  it("a seeded vendor owner with no sign-in rows is joined by a proven sign-in (the CI vendor flows)", async () => {
    const w = world({ users: [{ id: "u_vendor", email: "owner@qa-vendor-a.example.com", created_at: old }], invitations: [invite("owner@qa-vendor-a.example.com", "operator")] })
    expect(await userEmailProven(w.container, w.users[0])).toBe("owner@qa-vendor-a.example.com")
    const userId = await userForIdentity(w.container, { provider: "email", subject: "owner@qa-vendor-a.example.com", email: "owner@qa-vendor-a.example.com", emailVerified: true, emailAuthoritative: true, privateRelay: false })
    expect(userId).toBe("u_vendor")
    expect(w.invitations[0]).toMatchObject({ status: "accepted", accepted_by: "u_vendor" })
    expect(w.users[0].metadata).toEqual({ sedra_email_proven: "owner@qa-vendor-a.example.com", sedra_email_proven_at: expect.any(String) })
  })
  it("an operator-created account stays trusted after it links a third-party Google address later", async () => {
    const w = world({ users: [{ id: "u_op", email: "ops@shop.bh", created_at: old }], identities: [{ id: "i", provider: "google", user_id: "u_op", email: "ops@shop.bh", email_verified: false, created_at: new Date() }] })
    expect(await userEmailProven(w.container, w.users[0])).toBe("ops@shop.bh")
  })
  it("an account created by a third-party Google sign-in stays untrusted, even after that Google account changes its email", async () => {
    const t = new Date(Date.now() - 3600e3)
    const w = world({ users: [{ id: "u_att", email: "victim@company.com", created_at: t }], identities: [{ id: "i", provider: "google", user_id: "u_att", email: "elsewhere@outlook.com", email_verified: true, created_at: new Date(t.getTime() + 500) }] })
    expect(await userEmailProven(w.container, w.users[0])).toBeNull()
    await expect(userForIdentity(w.container, { provider: "email", subject: "victim@company.com", email: "victim@company.com", emailVerified: true, emailAuthoritative: true, privateRelay: false })).rejects.toMatchObject({ details: { reason: "link_required" } })
  })
})

describe("Re-review 1: unlinking the original sign-in does not make a hijacked account look operator-made", () => {
  const T = new Date(Date.now() - 30 * 864e5)
  const hijacked = () => world({
    users: [{ id: "u_att", email: "victim@company.com", created_at: T }],
    identities: [{ id: "idn_g", provider: "google", subject: "g-att", user_id: "u_att", email: "victim@company.com", email_verified: true, created_at: new Date(T.getTime() + 400) }],
    sessions: [{ id: "ses_0", user_id: "u_att", provider: "google", created_at: new Date(T.getTime() + 500), revoked_at: null }],
    invitations: [invite("victim@company.com")],
  })
  it("link Apple, unlink the original Google row: still untrusted; the victim's email-code sign-in is refused and the invitation stays pending", async () => {
    const w = hijacked()
    const bearer = await appBearer(w, "u_att")
    const linked = await call(linkRoute, w.container, { identity_token: appleToken({ sub: "a-att", email: "x9@privaterelay.appleid.com", is_private_email: true }), nonce: NONCE }, { params: { provider: "apple" }, headers: { authorization: bearer } })
    expect(linked.statusCode).toBe(200)
    const unlinked = await call(unlinkRoute, w.container, {}, { params: { provider: "google" }, headers: { authorization: bearer } })
    expect(unlinked.statusCode).toBe(200)
    expect(w.identities.map((i) => i.provider)).toEqual(["apple"])
    expect(await userEmailProven(w.container, w.users[0])).toBeNull()
    await expect(userForIdentity(w.container, { provider: "email", subject: "victim@company.com", email: "victim@company.com", emailVerified: true, emailAuthoritative: true, privateRelay: false })).rejects.toMatchObject({ details: { reason: "link_required" } })
    expect(w.invitations[0].status).toBe("pending")
  })
  it("the first session alone marks an account as created by a sign-in, even with no audited unlink and no rows left", async () => {
    const w = hijacked()
    w.identities.length = 0
    expect(await userEmailProven(w.container, w.users[0])).toBeNull()
  })
  it("any audited unlink makes the account count as created by a sign-in", async () => {
    const w = world({ users: [{ id: "u_op", email: "ops@shop.bh", created_at: T }] })
    w.auditLogs.push({ capability: "me.identities.unlink", actor_id: "u_op" })
    expect(await userEmailProven(w.container, w.users[0])).toBeNull()
  })
  it("a seeded account with a session issued at creation (the CI platform admin) is trusted through its marker", async () => {
    const w = world({ users: [{ id: "u_ci", email: "superadmin@foulad-os.test", created_at: T, metadata: { sedra_email_proven: "superadmin@foulad-os.test" } }], sessions: [{ id: "s", user_id: "u_ci", created_at: T }] })
    expect(await userEmailProven(w.container, w.users[0])).toBe("superadmin@foulad-os.test")
  })
})

describe("Re-review 2: POST /admin/invites/accept keeps the invitation's email", () => {
  const run = async (body: any) => {
    const req: any = { query: { token: "tok" }, body, scope: { resolve: () => ({ validateInviteToken: async () => ({ id: "invite_1", email: "Staff@Shop.bh" }) }) } }
    const res: any = { statusCode: 200, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this } }
    const next = jest.fn()
    await adminInviteEmailGuard(req, res, next)
    return { req, res, next }
  }
  it("refuses a different email", async () => {
    const { res, next } = await run({ email: "attacker@victim.bh", first_name: "A" })
    expect(res.statusCode).toBe(400)
    expect(next).not.toHaveBeenCalled()
  })
  it("sets a missing email to the invitation's; accepts the same email in another case", async () => {
    const a = await run({ first_name: "S" })
    expect([a.next.mock.calls.length, a.req.body.email]).toEqual([1, "Staff@Shop.bh"])
    const b = await run({ email: "staff@shop.bh" })
    expect([b.next.mock.calls.length, b.req.body.email]).toEqual([1, "Staff@Shop.bh"])
  })
  it("leaves an invalid token to Medusa", async () => {
    const req: any = { query: { token: "bad" }, body: { email: "x@y.bh" }, scope: { resolve: () => ({ validateInviteToken: async () => { throw new Error("invalid") } }) } }
    const next = jest.fn()
    await adminInviteEmailGuard(req, {} as any, next)
    expect(next).toHaveBeenCalledWith()
  })
})
