import SandboxPaymentProvider from "../../../modules/payment-sandbox/service"

/**
 * Production refuses to start with missing, default or short signing secrets (medusa-config.ts), and the sandbox
 * payment provider refuses a short webhook secret. "Production" includes a Railway deployment whatever NODE_ENV says.
 */
const KEYS = ["NODE_ENV", "JWT_SECRET", "COOKIE_SECRET", "APP_JWT_SECRET", "RAILWAY_ENVIRONMENT_ID"]
const saved: Record<string, string | undefined> = {}
beforeEach(() => { for (const k of KEYS) saved[k] = process.env[k] })
afterEach(() => { for (const k of KEYS) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])) })

const loadConfig = () => {
  let cfg: any
  jest.isolateModules(() => { cfg = require("../../../../medusa-config") })
  return cfg
}
const prod = (over: Record<string, string | undefined>) => {
  process.env.NODE_ENV = "production"
  delete process.env.RAILWAY_ENVIRONMENT_ID
  process.env.JWT_SECRET = "j".repeat(64); process.env.COOKIE_SECRET = "c".repeat(64); process.env.APP_JWT_SECRET = "a".repeat(64)
  for (const [k, v] of Object.entries(over)) (v === undefined ? delete process.env[k] : (process.env[k] = v))
}

describe("medusa-config production secrets", () => {
  it("starts with production-length secrets", () => {
    prod({})
    expect(loadConfig().projectConfig.http.jwtSecret).toBe("j".repeat(64))
  })
  it("refuses missing, default or short JWT_SECRET / COOKIE_SECRET", () => {
    for (const over of [{ JWT_SECRET: undefined }, { JWT_SECRET: "supersecret" }, { JWT_SECRET: "short-secret" }, { COOKIE_SECRET: "x".repeat(31) }]) {
      prod(over)
      expect(loadConfig).toThrow(/must be set in production/)
    }
  })
  it("refuses a short APP_JWT_SECRET but allows it unset", () => {
    prod({ APP_JWT_SECRET: "short" })
    expect(loadConfig).toThrow(/APP_JWT_SECRET/)
    prod({ APP_JWT_SECRET: undefined })
    expect(loadConfig).not.toThrow()
  })
  it("applies on Railway even with NODE_ENV=development", () => {
    prod({ NODE_ENV: "development", RAILWAY_ENVIRONMENT_ID: "env_1", JWT_SECRET: undefined })
    expect(loadConfig).toThrow(/JWT_SECRET must be set in production/)
  })
  it("keeps development defaults locally", () => {
    prod({ NODE_ENV: "development", JWT_SECRET: undefined, COOKIE_SECRET: "short", APP_JWT_SECRET: undefined })
    const c = loadConfig().projectConfig.http
    expect(c.jwtSecret).toBe("dev-only-jwt_secret")
    expect(c.cookieSecret).toBe("short")
  })
})

describe("sandbox payment webhook secret", () => {
  it("is required (32+ characters) in production", () => {
    prod({})
    expect(() => SandboxPaymentProvider.validateOptions({})).toThrow(/webhookSecret/)
    expect(() => SandboxPaymentProvider.validateOptions({ webhookSecret: "short" })).toThrow(/webhookSecret/)
    expect(() => SandboxPaymentProvider.validateOptions({ webhookSecret: "w".repeat(43) })).not.toThrow()
    prod({ NODE_ENV: "development", RAILWAY_ENVIRONMENT_ID: "env_1" })
    expect(() => SandboxPaymentProvider.validateOptions({})).toThrow(/webhookSecret/)
  })
  it("is optional in local development", () => {
    prod({ NODE_ENV: "test" })
    expect(() => SandboxPaymentProvider.validateOptions({})).not.toThrow()
  })
})
