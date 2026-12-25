jest.mock("../actor", () => ({ actorFromUser: jest.fn() }))
import jwt from "jsonwebtoken"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { TENANT_MODULE } from "../../../modules/tenant"
import { isLocalDevelopment, isProductionRuntime, railwayMarkers } from "../runtime-env"
import { devSessionsRestricted, isProduction } from "../test-accounts"
import { appActor, userForIdentity, verifyDev } from "../app-auth"
import { actorFromUser } from "../actor"

// These fixtures have no database: the deletion marker lookup (real SQL, covered by the real-PostgreSQL account-deletion specs) is stubbed to "not deleted".
jest.mock("../account-deleted", () => ({ isAccountDeleted: async () => false, assertAccountActive: async () => undefined }))

/** Production is fail-closed: only a positively identified local process is development. */
const RAILWAY = { RAILWAY_ENVIRONMENT: "production", RAILWAY_ENVIRONMENT_ID: "env", RAILWAY_PROJECT_ID: "prj", RAILWAY_SERVICE_ID: "svc" }

describe("isProductionRuntime", () => {
  it("is production with NODE_ENV=production", () => {
    expect(isProductionRuntime({ NODE_ENV: "production" })).toBe(true)
  })
  it("treats Railway deployment markers as production whatever NODE_ENV says", () => {
    for (const NODE_ENV of ["development", "test", undefined, ""]) {
      expect(isProductionRuntime({ ...RAILWAY, NODE_ENV })).toBe(true)
    }
    expect(isProductionRuntime({ NODE_ENV: "development", RAILWAY_DEPLOYMENT_ID: "d1" })).toBe(true)
  })
  it("treats an unset or unknown NODE_ENV as production", () => {
    expect(isProductionRuntime({})).toBe(true)
    expect(isProductionRuntime({ NODE_ENV: "staging" })).toBe(true)
  })
  it("keeps local development and tests local, even with only a Railway CLI token", () => {
    expect(isLocalDevelopment({ NODE_ENV: "development" })).toBe(true)
    expect(isLocalDevelopment({ NODE_ENV: "test" })).toBe(true)
    expect(isLocalDevelopment({ NODE_ENV: "development", RAILWAY_TOKEN: "t", RAILWAY_API_TOKEN: "t" })).toBe(true)
    expect(railwayMarkers({ RAILWAY_TOKEN: "t", RAILWAY_PROJECT_ID: "p", RAILWAY_SERVICE_ID: "" })).toEqual(["RAILWAY_PROJECT_ID"])
  })
})

describe("developer sessions on a Railway deployment with NODE_ENV=development", () => {
  const saved = { ...process.env }
  const SECRET = "d".repeat(40)
  beforeEach(() => {
    process.env.NODE_ENV = "development"
    Object.assign(process.env, RAILWAY)
    process.env.FOULAD_DEV_AUTH_SECRET = SECRET
    process.env.APP_JWT_SECRET = "a".repeat(64)
    process.env.FOULAD_SUPERADMIN_EMAILS = "qa-admin@example.test"
  })
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })

  it("count as production and are restricted", () => {
    expect(isProduction()).toBe(true)
    expect(devSessionsRestricted()).toBe(true)
  })
  it("does not accept the development secret at all (developer sign-in is unreachable without the QA secret)", () => {
    expect(() => verifyDev(SECRET, "owner@realshop.com")).toThrow(/Not found/)
    expect(() => verifyDev(SECRET, "qa-owner@example.test")).toThrow(/Not found/)
  })
  it("never bootstraps a platform admin from a developer sign-in", async () => {
    const createPlatformAdmins = jest.fn()
    const access = { listAppIdentities: async () => [{ id: "idn_1", user_id: "u1" }], updateAppIdentities: async () => ({}), listInvitations: async () => [] }
    const tenants = { listPlatformAdmins: async () => [], createPlatformAdmins }
    const container = { resolve: (k: string) => (k === APP_ACCESS_MODULE ? access : k === TENANT_MODULE ? tenants : {}) }
    await userForIdentity(container, { provider: "dev", subject: "dev:qa-admin@example.test", email: "qa-admin@example.test", emailVerified: true, privateRelay: false })
    expect(createPlatformAdmins).not.toHaveBeenCalled()
  })
  it("confines a developer session to test businesses and drops platform admin", async () => {
    ;(actorFromUser as jest.Mock).mockResolvedValue({ type: "user", id: "u1", scopes: "*", platformAdmin: true, memberships: { t_real: "owner", t_qa: "owner", t_noqat: "owner" }, vendorScopes: { t_real: "v1" } })
    const access = { listAppSessions: async () => [{ id: "s1", user_id: "u1", provider: "dev", revoked_at: null }] }
    // QA scope (qa-scope.ts): only QA businesses survive, i.e. a permanent QA business flagged test_business. A real
    // business that is (wrongly) flagged, like noqat was, is dropped too.
    const tenants = { listTenants: async () => [{ id: "t_real", handle: "midad-store", settings: {} }, { id: "t_qa", handle: "qa-shop", settings: { test_business: true } }, { id: "t_noqat", handle: "noqat", settings: { test_business: true } }] }
    const container = { resolve: (k: string) => (k === APP_ACCESS_MODULE ? access : tenants) }
    const token = jwt.sign({ sub: "u1", sid: "s1", typ: "foulad_app" }, process.env.APP_JWT_SECRET!, { algorithm: "HS256", issuer: "foulad-os", audience: "foulad-app", expiresIn: 60 })
    const { actor } = await appActor(container, `Bearer ${token}`)
    expect(actor.platformAdmin).toBe(false)
    expect(actor.memberships).toEqual({ t_qa: "owner" })
    expect(actor.vendorScopes).toEqual({})
  })
  it("local development (no Railway markers) keeps the unrestricted developer session", async () => {
    for (const k of Object.keys(RAILWAY)) delete process.env[k]
    expect(devSessionsRestricted()).toBe(false)
    expect(verifyDev(SECRET, "owner@realshop.com").email).toBe("owner@realshop.com")
    ;(actorFromUser as jest.Mock).mockResolvedValue({ type: "user", id: "u1", scopes: "*", platformAdmin: true, memberships: { t_real: "owner" }, vendorScopes: {} })
    const access = { listAppSessions: async () => [{ id: "s1", user_id: "u1", provider: "dev", revoked_at: null }] }
    const container = { resolve: () => access }
    const token = jwt.sign({ sub: "u1", sid: "s1", typ: "foulad_app" }, process.env.APP_JWT_SECRET!, { algorithm: "HS256", issuer: "foulad-os", audience: "foulad-app", expiresIn: 60 })
    expect((await appActor(container, `Bearer ${token}`)).actor.platformAdmin).toBe(true)
  })
})

describe("secret-box development key", () => {
  const saved = { ...process.env }
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })
  it("is never used on a Railway deployment, even with NODE_ENV=development", () => {
    const { seal, secretsConfigured } = require("../secret-box")
    delete process.env.SEDRA_SECRETS_KEY
    process.env.NODE_ENV = "development"
    expect(seal({ a: "b" }, "aad").key_id).toBe("dev")
    process.env.RAILWAY_ENVIRONMENT_ID = "env_1"
    expect(secretsConfigured()).toBe(false)
    expect(() => seal({ a: "b" }, "aad")).toThrow(/not configured/)
  })
})
