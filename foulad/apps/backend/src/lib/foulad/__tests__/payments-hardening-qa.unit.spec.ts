/**
 * QA security re-review of feat/payment-gateways-hardening (defect demonstrations, expected to FAIL until fixed).
 * Runtime glue is mocked the same way as payment-runtime.unit.spec.ts; fictional credentials.
 */
const events: any[] = []
const CREDIMAX = { merchant_id: "TESTQA000001", api_password: "fictional-pw", webhook_secret: "F".repeat(32) }
const ACCOUNT = { id: "mpa_1", tenant_id: "ten_1", provider: "credimax", mode: "sandbox" }

// Sandbox gateway sessions run for a test business only (a real business is refused: gateway-sandbox-only.unit.spec.ts).
jest.mock("../root-container", () => ({ rootContainer: () => ({ resolve: () => ({ listPayments: async () => [], retrieveTenant: async (id: string) => ({ id, handle: "qa-shop", settings: {} }) }) }) }))
jest.mock("../gateway-runtime", () => ({
  PUBLIC_API: () => "https://api.sedra.one",
  accountById: async () => ACCOUNT,
  enabledAccount: async () => ACCOUNT,
  credentialsOf: () => CREDIMAX,
  assertReturnUrl: async (_c: any, _t: any, u: string) => u,
  tenantOfSession: async () => "ten_1",
  tenantName: async () => "Fictional Shop",
  liveAllowed: () => false,
  lastReturn: async () => undefined,
  sessionOf: async (_c: any, id: string) => ({ id, data: sessionData }),
  sessionEvents: async () => [],
  recordEvent: async (_c: any, _a: any, kind: string, detail: any) => { events.push({ kind, detail }) },
  recordEventOnce: async (_c: any, _a: any, kind: string, detail: any) => { events.push({ kind, detail }); return true },
}))

let sessionData: any = {}
let order: any = {}
beforeEach(() => {
  events.length = 0
  delete process.env.CREDIMAX_API_BASE
  sessionData = { gateway: "credimax", mode: "sandbox", tenant_id: "ten_1", account_id: "mpa_1", reference: "payses_R1", provider_ref: "payses_R1", amount: 5, currency_code: "bhd" }
  ;(global as any).fetch = async () => ({ status: 200, ok: true, text: async () => JSON.stringify(order) }) as any
})

const { CredimaxSandboxProvider, BenefitSandboxProvider } = require("../../../modules/payment-gateways/service")

describe("QA: CrediMax amount confirmation", () => {
  it("a partially captured order (1.000 of 5.000 BHD taken) does not complete the 5.000 BHD session", async () => {
    // Retrieve Order: order.amount is what was requested; totalCapturedAmount is what was actually taken.
    order = { id: "payses_R1", status: "PARTIALLY_CAPTURED", amount: 5, totalCapturedAmount: 1, totalRefundedAmount: 0, currency: "BHD", result: "SUCCESS" }
    const out = await new (CredimaxSandboxProvider as any)({}, {}).authorizePayment({ data: sessionData })
    expect(out.status).not.toBe("captured")
    expect(out.status).not.toBe("authorized")
  })
})

describe("QA: BENEFIT cannot be confirmed yet, so it must not take the shopper's money", () => {
  // Updated for the owner's TestFlight-first policy (feat/benefit-server-verification): the server-side inquiry now
  // confirms BENEFIT payments and sandbox checkout is enabled for authorized testing. Real money (live) stays refused
  // until the owner approves; this is what this check now guards.
  it("refuses to start a LIVE BENEFIT checkout until the owner approves live", async () => {
    const creds = { tranportal_id: "qatranportal01", tranportal_password: "pw", resource_key: "A".repeat(32) }
    const { benefit } = require("../gateways/benefit")
    await expect(benefit.createCheckout(creds, "live", { reference: "payses_B1", amount: 1, currency: "bhd", return_url: "https://api.sedra.one/r" })).rejects.toThrow()
    expect(BenefitSandboxProvider).toBeDefined()
  })
})
