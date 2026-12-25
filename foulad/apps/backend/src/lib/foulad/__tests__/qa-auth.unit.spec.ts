jest.mock("../actor", () => ({ actorFromUser: jest.fn() }))
import crypto from "crypto"
import jwt from "jsonwebtoken"
import { Modules } from "@medusajs/framework/utils"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { devSecretMatches, qaSecretMatches, testCredential, testCredentialsEnabled } from "../qa-auth"
import { appActor, signInWith, userForIdentity, verifyDev } from "../app-auth"
import { actorFromUser } from "../actor"

// These fixtures have no database: the deletion marker lookup (real SQL, covered by the real-PostgreSQL account-deletion specs) is stubbed to "not deleted".
jest.mock("../account-deleted", () => ({ isAccountDeleted: async () => false, assertAccountActive: async () => undefined }))

/** QA-scoped test credential: production keeps only the hash; QA access is always confined. */
const QA = "q".repeat(48)
const DEV = "d".repeat(40)
const HASH = crypto.createHash("sha256").update(QA).digest("hex")
const RAILWAY = { RAILWAY_ENVIRONMENT: "production", RAILWAY_PROJECT_ID: "prj", RAILWAY_SERVICE_ID: "svc" }

const saved = { ...process.env }
function setEnv(vars: Record<string, string | undefined>) {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
  Object.assign(process.env, saved)
  for (const k of ["FOULAD_DEV_AUTH_SECRET", "SEDRA_QA_AUTH_SECRET_SHA256", "FOULAD_SUPERADMIN_EMAILS", ...Object.keys(RAILWAY)]) delete process.env[k]
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v
}
afterAll(() => setEnv({}))

describe("qaSecretMatches", () => {
  it("accepts only the secret whose SHA-256 is configured", () => {
    const env = { SEDRA_QA_AUTH_SECRET_SHA256: HASH }
    expect(qaSecretMatches(QA, env)).toBe(true)
    expect(qaSecretMatches(QA.toUpperCase(), env)).toBe(false)
    expect(qaSecretMatches(QA.slice(1), env)).toBe(false)
    expect(qaSecretMatches(HASH, env)).toBe(false) // the hash itself is not a credential
    expect(qaSecretMatches(undefined, env)).toBe(false)
    expect(qaSecretMatches({ toString: () => QA }, env)).toBe(false)
  })
  it("is off without a well-formed hash and refuses short secrets", () => {
    expect(qaSecretMatches(QA, {})).toBe(false)
    expect(qaSecretMatches(QA, { SEDRA_QA_AUTH_SECRET_SHA256: HASH.slice(2) })).toBe(false)
    const short = "s".repeat(31)
    expect(qaSecretMatches(short, { SEDRA_QA_AUTH_SECRET_SHA256: crypto.createHash("sha256").update(short).digest("hex") })).toBe(false)
  })
})

describe("the development secret stays development-only", () => {
  it("is ignored on production (NODE_ENV=production or a Railway deployment), even when set", () => {
    for (const env of [{ NODE_ENV: "production", FOULAD_DEV_AUTH_SECRET: DEV }, { NODE_ENV: "development", FOULAD_DEV_AUTH_SECRET: DEV, ...RAILWAY }, { FOULAD_DEV_AUTH_SECRET: DEV }]) {
      expect(devSecretMatches(DEV, env)).toBe(false)
      expect(testCredential(DEV, env)).toBeNull()
      expect(testCredentialsEnabled(env)).toBe(false)
    }
  })
  it("works locally", () => {
    expect(testCredential(DEV, { NODE_ENV: "development", FOULAD_DEV_AUTH_SECRET: DEV })).toBe("dev")
    expect(testCredential(DEV, { NODE_ENV: "test", FOULAD_DEV_AUTH_SECRET: DEV })).toBe("dev")
  })
  it("never doubles as the QA secret, and the QA secret never as the development secret", () => {
    const env = { NODE_ENV: "production", FOULAD_DEV_AUTH_SECRET: DEV, SEDRA_QA_AUTH_SECRET_SHA256: HASH }
    expect(testCredential(DEV, env)).toBeNull()
    expect(testCredential(QA, env)).toBe("qa")
    expect(testCredential(QA, { NODE_ENV: "development", FOULAD_DEV_AUTH_SECRET: DEV })).toBeNull()
  })
  it("developer sign-in on production: 404 with only the development secret, 401 for it once QA is configured", () => {
    setEnv({ NODE_ENV: "production", FOULAD_DEV_AUTH_SECRET: DEV })
    expect(() => verifyDev(DEV, "qa@example.com")).toThrow(/Not found/)
    setEnv({ NODE_ENV: "production", FOULAD_DEV_AUTH_SECRET: DEV, SEDRA_QA_AUTH_SECRET_SHA256: HASH })
    expect(() => verifyDev(DEV, "qa@example.com")).toThrow(/Invalid developer secret/)
  })
})

describe("the QA secret works only for reserved test identities", () => {
  for (const [label, env] of [
    ["production", { NODE_ENV: "production" }],
    ["a Railway deployment with NODE_ENV=development", { NODE_ENV: "development", ...RAILWAY }],
    ["local development", { NODE_ENV: "development" }],
  ] as const) {
    it(`on ${label}`, () => {
      setEnv({ ...env, SEDRA_QA_AUTH_SECRET_SHA256: HASH })
      for (const e of ["owner@realshop.com", "dr.foulad@icloud.com", "apple.0123456789abcdef@users.sedra.invalid", "x@example.com.evil.net"]) {
        expect(() => verifyDev(QA, e)).toThrow(/limited to test accounts/)
      }
      const id = verifyDev(QA, "qa-sedra-reviewer@example.com")
      expect(id).toMatchObject({ provider: "dev", email: "qa-sedra-reviewer@example.com", credential: "qa" })
      expect(() => verifyDev("x".repeat(48), "qa@example.com")).toThrow(/Invalid developer secret/)
    })
  }
})

describe("a QA secret never grants platform administration", () => {
  beforeEach(() => setEnv({ NODE_ENV: "development", SEDRA_QA_AUTH_SECRET_SHA256: HASH, FOULAD_SUPERADMIN_EMAILS: "qa-admin@example.test", APP_JWT_SECRET: "a".repeat(64) }))

  it("skips the super-admin bootstrap even locally and even for a configured super-admin email", async () => {
    const createPlatformAdmins = jest.fn()
    const access = { listAppIdentities: async () => [{ id: "idn_1", user_id: "u1" }], updateAppIdentities: async () => ({}), listInvitations: async () => [] }
    const container = { resolve: (k: string) => (k === APP_ACCESS_MODULE ? access : k === TENANT_MODULE ? { listPlatformAdmins: async () => [], createPlatformAdmins } : {}) }
    await userForIdentity(container, verifyDev(QA, "qa-admin@example.test"))
    expect(createPlatformAdmins).not.toHaveBeenCalled()
  })

  it("confines a QA session on every request, whatever NODE_ENV says", async () => {
    ;(actorFromUser as jest.Mock).mockResolvedValue({ type: "user", id: "u1", scopes: "*", platformAdmin: true, memberships: { t_real: "owner", t_qa: "owner" }, vendorScopes: { t_real: "v1" } })
    const access = { listAppSessions: async () => [{ id: "s1", user_id: "u1", provider: "qa", revoked_at: null }] }
    const tenants = { listTenants: async () => [{ id: "t_real", handle: "midad-store", settings: {} }, { id: "t_qa", handle: "qa-shop", settings: { test_business: true } }] } // QA scope: a flagged permanent QA business
    const container = { resolve: (k: string) => (k === APP_ACCESS_MODULE ? access : tenants) }
    const token = jwt.sign({ sub: "u1", sid: "s1", typ: "foulad_app" }, process.env.APP_JWT_SECRET!, { algorithm: "HS256", issuer: "foulad-os", audience: "foulad-app", expiresIn: 60 })
    const { actor } = await appActor(container, `Bearer ${token}`)
    expect(actor).toMatchObject({ platformAdmin: false, memberships: { t_qa: "owner" }, vendorScopes: {}, qaSession: true })
  })

  it("signs in as a QA session, tagged in the audit log", async () => {
    const createAppSessions = jest.fn(async (r: any) => ({ id: "s9", ...r }))
    const createAuditLogs = jest.fn(async () => ({ id: "aud_1" }))
    const access = { listAppIdentities: async () => [{ id: "idn_1", user_id: "u1" }], updateAppIdentities: async () => ({}), listInvitations: async () => [], createAppSessions }
    const updateUsers = jest.fn(async (u: any) => u)
    const users = { listUsers: async () => [{ id: "u1", email: "qa-sedra-reviewer@example.com" }], updateUsers }
    const container = { resolve: (k: string) => (k === APP_ACCESS_MODULE ? access : k === Modules.USER ? users : k === AGENT_GOVERNANCE_MODULE ? { createAuditLogs } : k === TENANT_MODULE ? { listPlatformAdmins: async () => [] } : {}) }
    const out = await signInWith(container, "dev", { secret: QA, email: "qa-sedra-reviewer@example.com" }, "ci")
    expect(out.access_token).toBeTruthy()
    // The person carries the authoritative test-identity flag (production metrics attribute their activity to QA).
    expect(updateUsers).toHaveBeenCalledWith({ id: "u1", metadata: { sedra_qa_identity: true } })
    expect(createAppSessions).toHaveBeenCalledWith(expect.objectContaining({ provider: "qa", user_id: "u1" }))
    expect(createAuditLogs).toHaveBeenCalledWith(expect.objectContaining({ capability: "auth.qa_session.create", actor_id: "u1" }))
    expect(JSON.stringify((createAuditLogs.mock.calls as any[])[0][0])).not.toContain(QA)
  })

  it("refuses a QA sign-in through a test identity that was linked to a real person's account", async () => {
    const createAppSessions = jest.fn()
    const access = { listAppIdentities: async () => [{ id: "idn_1", user_id: "u_real" }], updateAppIdentities: async () => ({}), listInvitations: async () => [], createAppSessions }
    const users = { listUsers: async () => [{ id: "u_real", email: "owner@realshop.com" }] }
    const container = { resolve: (k: string) => (k === APP_ACCESS_MODULE ? access : k === Modules.USER ? users : {}) }
    await expect(signInWith(container, "dev", { secret: QA, email: "qa@example.com" })).rejects.toThrow(/limited to test accounts/)
    expect(createAppSessions).not.toHaveBeenCalled()
  })
})
