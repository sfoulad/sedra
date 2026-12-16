import { localStandIn } from "../gateways/types"
import { hostFor } from "../gateways/benefit"
import { tap } from "../gateways/tap"
import { credimax } from "../gateways/credimax"

/**
 * Sandbox/live isolation of provider hosts: an environment override may only name a loopback stand-in in local
 * development. It can never point a sandbox account at a live host, and never applies on a production runtime
 * (NODE_ENV=production or a Railway deployment).
 */
const KEYS = ["NODE_ENV", "TAP_API_URL", "CREDIMAX_API_BASE", "BENEFIT_SANDBOX_HOST", "BENEFIT_LIVE_HOST", "RAILWAY_ENVIRONMENT_ID"]
const saved: Record<string, string | undefined> = {}
beforeEach(() => { for (const k of KEYS) saved[k] = process.env[k]; process.env.NODE_ENV = "test"; delete process.env.RAILWAY_ENVIRONMENT_ID })
afterEach(() => { for (const k of KEYS) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])) })

describe("localStandIn", () => {
  it("accepts loopback stand-ins in local development", () => {
    expect(localStandIn("http://localhost:9311/")).toBe("http://localhost:9311")
    expect(localStandIn("http://127.0.0.1:9313")).toBe("http://127.0.0.1:9313")
    expect(localStandIn("http://[::1]:9000")).toBe("http://[::1]:9000")
    expect(localStandIn("http://bank.localhost:8080")).toBe("http://bank.localhost:8080")
  })
  it("rejects real, look-alike and malformed hosts", () => {
    for (const v of ["https://www.benefit-gateway.bh", "https://api.tap.company", "https://evil.example", "http://localhost.evil.example", "http://127.0.0.1.nip.io", "file:///etc/passwd", "not a url"]) {
      expect(localStandIn(v)).toBeNull()
    }
  })
  it("is ignored on a production runtime, including Railway with NODE_ENV=development", () => {
    process.env.NODE_ENV = "production"
    expect(localStandIn("http://localhost:9311")).toBeNull()
    process.env.NODE_ENV = "development"; process.env.RAILWAY_ENVIRONMENT_ID = "env_1"
    expect(localStandIn("http://localhost:9311")).toBeNull()
  })
})

describe("BENEFIT host selection", () => {
  it("never sends a sandbox account to the live host through BENEFIT_SANDBOX_HOST", () => {
    process.env.BENEFIT_SANDBOX_HOST = "https://www.benefit-gateway.bh"
    expect(hostFor("sandbox")).toBe("https://www.test.benefit-gateway.bh")
    process.env.BENEFIT_SANDBOX_HOST = "https://www.benefit-gateway.bh.evil.example"
    expect(hostFor("sandbox")).toBe("https://www.test.benefit-gateway.bh")
  })
  it("uses a loopback stand-in locally, and BENEFIT's hosts in production", () => {
    process.env.BENEFIT_SANDBOX_HOST = "http://localhost:9315"
    process.env.BENEFIT_LIVE_HOST = "http://localhost:9316"
    expect(hostFor("sandbox")).toBe("http://localhost:9315")
    expect(hostFor("live")).toBe("http://localhost:9316")
    process.env.RAILWAY_ENVIRONMENT_ID = "env_1"
    expect(hostFor("sandbox")).toBe("https://www.test.benefit-gateway.bh")
    expect(hostFor("live")).toBe("https://www.benefit-gateway.bh")
  })
})

describe("Tap and CrediMax overrides", () => {
  let urls: string[] = []
  beforeEach(() => {
    urls = []
    ;(global as any).fetch = async (url: string) => { urls.push(url); return { status: 200, ok: true, text: async () => "{}" } }
  })
  it("Tap ignores a non-loopback TAP_API_URL", async () => {
    process.env.TAP_API_URL = "https://evil.example"
    await tap.testConnection({ secret_key: "sk_test_fictional0001" }, "sandbox").catch(() => null)
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.every((u) => u.startsWith("https://api.tap.company/"))).toBe(true)
  })
  it("CrediMax ignores a non-loopback CREDIMAX_API_BASE", async () => {
    process.env.CREDIMAX_API_BASE = "https://evil.example"
    await credimax.testConnection({ merchant_id: "TEST123", api_password: "pw" }, "sandbox").catch(() => null)
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.every((u) => u.startsWith("https://credimax.gateway.mastercard.com/"))).toBe(true)
  })
})
