/**
 * CORE-030: Google and Apple sign-in from the MCP authorization page (web) must reach the SAME Sedra account as the
 * iOS app. Core keys a provider identity on (provider, sub) only, never on the audience (client) that the token was
 * issued to: Apple's `sub` is per developer team (com.sedra.app and its Services ID com.sedra.web share it) and
 * Google's `sub` is per Google account. Audiences are additive lists, so adding the web ids keeps the app's working.
 * The provider JWKS is replaced by a local key and the modules by in-memory fakes; no network, no database.
 */
import crypto from "crypto"
import jwt from "jsonwebtoken"

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
jest.mock("jwks-rsa", () => () => ({ getSigningKey: (_kid: string, cb: any) => cb(null, { getPublicKey: () => publicKey.export({ type: "spki", format: "pem" }) }) }))
jest.mock("../actor", () => ({ actorFromUser: jest.fn() }))
const created: any[] = []
jest.mock("@medusajs/medusa/core-flows", () => ({
  createUsersWorkflow: () => ({ run: async ({ input }: any) => ({ result: input.users.map((u: any) => { const user = { id: `user_new_${created.length + 1}`, ...u }; created.push(user); return user }) }) }),
}))
import { verifyApple, verifyGoogle, userForIdentity } from "../app-auth"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

const sign = (claims: Record<string, unknown>) => jwt.sign({ exp: Math.floor(Date.now() / 1000) + 300, ...claims }, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { algorithm: "RS256", keyid: "k1" })
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

/** In-memory users, provider identities, platform admins and invitations. */
function fakeContainer(o: { users?: any[]; admins?: string[] } = {}) {
  const users = [...(o.users ?? [])]
  const identities: any[] = []
  const admins = [...(o.admins ?? [])]
  // Exact values, or { $ilike } (case-insensitive exact match, wildcards escaped) as the module services accept.
  const match = (row: any, f: any) => Object.entries(f).every(([k, v]: [string, any]) =>
    v && typeof v === "object" && "$ilike" in v ? String(row[k] ?? "").toLowerCase() === String(v.$ilike).replace(/\\([\\%_])/g, "$1").toLowerCase() : row[k] === v)
  const services: Record<string, any> = {
    user: { listUsers: async (f: any) => users.filter((u) => match(u, f)) },
    [APP_ACCESS_MODULE]: {
      listAppIdentities: async (f: any) => identities.filter((i) => match(i, f)),
      createAppIdentities: async (d: any) => { const i = { id: `ident_${identities.length + 1}`, ...d }; identities.push(i); return i },
      updateAppIdentities: async (d: any) => Object.assign(identities.find((i) => i.id === d.id), d),
      listInvitations: async () => [],
      listAppSessions: async () => [],
    },
    [AGENT_GOVERNANCE_MODULE]: { listAuditLogs: async () => [] },
    [TENANT_MODULE]: { listPlatformAdmins: async (f: any) => admins.filter((id) => id === f.user_id).map((user_id) => ({ user_id })) },
  }
  return { container: { resolve: (k: string) => services[k] }, users, identities }
}

const env = { APPLE_AUDIENCES: process.env.APPLE_AUDIENCES, GOOGLE_AUDIENCES: process.env.GOOGLE_AUDIENCES, FOULAD_SUPERADMIN_EMAILS: process.env.FOULAD_SUPERADMIN_EMAILS }
const IOS_GOOGLE = "111111111111-iosclient000000000000000000.apps.googleusercontent.com"
const WEB_GOOGLE = "159424665790-ppahc0jvo883a5gf6k11rhd8altb8sl2.apps.googleusercontent.com"
beforeAll(() => {
  // Production shape after CORE-030: the app's ids stay, the web ids are appended.
  process.env.APPLE_AUDIENCES = "com.sedra.app,com.sedra.web"
  process.env.GOOGLE_AUDIENCES = `${IOS_GOOGLE},${WEB_GOOGLE}`
  delete process.env.FOULAD_SUPERADMIN_EMAILS
})
afterAll(() => { Object.assign(process.env, env); for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k] })
beforeEach(() => { created.length = 0 })

const apple = (aud: string, extra: Record<string, unknown> = {}) => verifyApple(sign({ iss: "https://appleid.apple.com", aud, sub: "001234.team-scoped-apple-sub", email: "Owner@Example.com", email_verified: "true", nonce: sha("raw-nonce-0123456789"), ...extra }), "raw-nonce-0123456789")
// Google web clients use a hash commitment like Apple: the token carries SHA-256(raw) (hex), Core receives the raw nonce.
const GRAW = "gnonce-0123456789abcdef"
const google = (aud: string, extra: Record<string, unknown> = {}) => verifyGoogle(sign({ iss: "https://accounts.google.com", aud, sub: "109876543210987654321", email: "owner@example.com", email_verified: true, nonce: aud === WEB_GOOGLE ? sha(GRAW) : GRAW, ...extra }), GRAW)

describe("audiences are additive: the iOS app and the MCP web sign-in both verify", () => {
  it("Apple accepts com.sedra.app (iOS) and com.sedra.web (MCP), and refuses anything else", async () => {
    await expect(apple("com.sedra.app")).resolves.toMatchObject({ provider: "apple", subject: "001234.team-scoped-apple-sub", email: "owner@example.com", emailVerified: true })
    await expect(apple("com.sedra.web")).resolves.toMatchObject({ provider: "apple", subject: "001234.team-scoped-apple-sub" })
    await expect(apple("com.other.web")).rejects.toThrow(/Invalid Apple identity token/)
  })
  it("Google accepts the iOS client and the web client, and refuses anything else", async () => {
    await expect(google(IOS_GOOGLE)).resolves.toMatchObject({ provider: "google", subject: "109876543210987654321" })
    await expect(google(WEB_GOOGLE)).resolves.toMatchObject({ provider: "google", subject: "109876543210987654321" })
    await expect(google("222-other.apps.googleusercontent.com")).rejects.toThrow(/Invalid Google ID token/)
  })
  it("an expired token is refused", async () => {
    const t = sign({ iss: "https://accounts.google.com", aud: WEB_GOOGLE, sub: "1", nonce: sha(GRAW), exp: Math.floor(Date.now() / 1000) - 10 })
    await expect(verifyGoogle(t, GRAW)).rejects.toThrow(/Invalid Google ID token/)
  })
})

describe("one person, one Sedra account across the app and MCP", () => {
  it("Apple: the same team-scoped sub from com.sedra.app and com.sedra.web is the same identity and user", async () => {
    const f = fakeContainer()
    const fromApp = await userForIdentity(f.container, await apple("com.sedra.app"))
    const fromMcp = await userForIdentity(f.container, await apple("com.sedra.web"))
    expect(fromMcp).toBe(fromApp)
    expect(f.identities).toHaveLength(1)
    expect(created).toHaveLength(1)
  })
  it("Google: the same sub from the iOS client and the web client is the same identity and user", async () => {
    const f = fakeContainer()
    const a = await userForIdentity(f.container, await google(IOS_GOOGLE))
    const b = await userForIdentity(f.container, await google(WEB_GOOGLE))
    expect(b).toBe(a)
    expect(f.identities).toHaveLength(1)
  })
  it("the identity found by (provider, sub) wins even if the provider email changed since", async () => {
    const f = fakeContainer({ users: [{ id: "user_other", email: "new@example.com" }] })
    const first = await userForIdentity(f.container, await google(WEB_GOOGLE))
    const again = await userForIdentity(f.container, await google(WEB_GOOGLE, { email: "new@example.com" }))
    expect(again).toBe(first)
    expect(again).not.toBe("user_other")
  })
  // Provider identity linking policy (ADR 0017, #60): only an email the provider is AUTHORITATIVE for links a new
  // sign-in to an existing account (Google: Gmail or Workspace with a matching hd; Apple: relay or Apple domains).
  it("an authoritative verified email that matches an existing account (e.g. email-code sign-in) links to it, no duplicate", async () => {
    for (const id of [await google(WEB_GOOGLE, { email: "owner@gmail.com" }), await apple("com.sedra.web", { email: "owner@icloud.com" })]) {
      const f = fakeContainer({ users: [{ id: "user_existing", email: id.email }] })
      expect(await userForIdentity(f.container, id)).toBe("user_existing")
      expect(created).toHaveLength(0)
      expect(f.identities[0]).toMatchObject({ provider: id.provider, user_id: "user_existing" })
    }
  })
  it("a verified but NON-authoritative email (a third-party address) never links and creates no duplicate: link_required", async () => {
    for (const id of [await google(WEB_GOOGLE), await apple("com.sedra.web")]) {
      const f = fakeContainer({ users: [{ id: "user_existing", email: "owner@example.com" }] })
      await expect(userForIdentity(f.container, id)).rejects.toMatchObject({ details: { reason: "link_required", cause: "email_not_authoritative" } })
      expect(created).toHaveLength(0)
      expect(f.identities).toHaveLength(0)
    }
  })
  it("an UNVERIFIED email never links: a separate account with a synthetic address is created", async () => {
    const f = fakeContainer({ users: [{ id: "user_existing", email: "owner@example.com" }] })
    const u = await userForIdentity(f.container, await google(WEB_GOOGLE, { email_verified: false }))
    expect(u).not.toBe("user_existing")
    expect(created[0].email).toMatch(/^google\.[0-9a-f]{16}@users\.sedra\.invalid$/)
    // Apple: a missing or false email_verified does not link either.
    const g = fakeContainer({ users: [{ id: "user_existing", email: "owner@example.com" }] })
    expect(await userForIdentity(g.container, await apple("com.sedra.web", { email_verified: "false" }))).not.toBe("user_existing")
  })
  it("Apple private relay: the relay address (verified by Apple) is the account email; it never matches a real address", async () => {
    const f = fakeContainer({ users: [{ id: "user_existing", email: "owner@example.com" }] })
    const relay = await apple("com.sedra.web", { email: "abc123@privaterelay.appleid.com", is_private_email: "true" })
    expect(relay.privateRelay).toBe(true)
    const u = await userForIdentity(f.container, relay)
    expect(u).not.toBe("user_existing")
    expect(created[0].email).toBe("abc123@privaterelay.appleid.com")
    expect(f.identities[0]).toMatchObject({ is_private_relay: true })
    // The app later signs in with the same team-scoped sub: same account.
    expect(await userForIdentity(f.container, await apple("com.sedra.app", { email: "abc123@privaterelay.appleid.com", is_private_email: "true" }))).toBe(u)
  })
  it("a matching verified email of a platform administrator is never merged automatically (link_required)", async () => {
    const f = fakeContainer({ users: [{ id: "user_admin", email: "owner@gmail.com" }], admins: ["user_admin"] })
    await expect(userForIdentity(f.container, await google(WEB_GOOGLE, { email: "owner@gmail.com" }))).rejects.toMatchObject({ details: { reason: "link_required" } })
    expect(created).toHaveLength(0)
  })
})
