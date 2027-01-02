import fs from "fs"
import path from "path"
import { tap } from "../gateways/tap"
import { credimax } from "../gateways/credimax"
import { hostFor } from "../gateways/benefit"

/**
 * Pins the provider sandbox runner's host allowlist (tools/e2e/provider-sandbox/provider-hosts.json) to what the
 * adapters really contact, so the two cannot drift apart. No network: fetch is replaced and no credential is real.
 */
const hosts = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../../tools/e2e/provider-sandbox/provider-hosts.json"), "utf8"))
let urls: string[] = []
beforeAll(() => {
  delete process.env.TAP_API_URL; delete process.env.CREDIMAX_API_BASE; delete process.env.BENEFIT_SANDBOX_HOST; delete process.env.BENEFIT_LIVE_HOST
  ;(global as any).fetch = async (url: string) => {
    urls.push(url)
    return { status: 200, ok: true, text: async () => JSON.stringify({ id: "chg_1", session: { id: "S1" }, transaction: { url: "https://checkout.example/x" } }) } as any
  }
})
beforeEach(() => { urls = [] })

describe("provider sandbox host allowlist matches the adapters", () => {
  const input = { reference: "payses_1", amount: 1, currency: "bhd", return_url: "https://api.example.test/return" }
  it("Tap sandbox calls exactly the allowlisted host", async () => {
    await tap.createCheckout({ secret_key: "sk_test_abcdefgh123", publishable_key: "pk_test_abcdefgh123" }, "sandbox", input)
    expect(new URL(urls[0]).hostname).toBe(hosts.tap.host)
    expect(new URL(urls[0]).protocol).toBe("https:")
  })
  it("CrediMax sandbox calls a host the allowlist pattern accepts", async () => {
    await credimax.createCheckout({ merchant_id: "TESTQA000001", api_password: "pw" }, "sandbox", input)
    const h = new URL(urls[0]).hostname
    expect(new RegExp(hosts.credimax.host_pattern).test(h)).toBe(true)
    expect(new RegExp(hosts.credimax.host_pattern).test("x.gateway.mastercard.com.evil.example")).toBe(false)
  })
  it("BENEFIT sandbox uses the allowlisted test host and live uses a different host", () => {
    expect(new URL(hostFor("sandbox")).hostname).toBe(hosts.benefit.host)
    expect(new URL(hostFor("live")).hostname).not.toBe(hosts.benefit.host)
  })
  it("hosts shared with live are marked so the runner also checks the credential mode", () => {
    expect(hosts.tap.shared_with_live).toBe(true)
    expect(hosts.credimax.shared_with_live).toBe(true)
    expect(hosts.benefit.shared_with_live).toBe(false)
  })
})
