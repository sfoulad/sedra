const fetchStatus = jest.fn()
jest.mock("../gateway-runtime", () => ({
  accountById: jest.fn(async (_c: any, id: string) => ({ id, tenant_id: "ten_a", provider: (global as any).__gw ?? "tap", mode: "sandbox" })),
  credentialsOf: jest.fn(() => ({})),
  lastReturn: jest.fn(async () => ({ tap_id: "chg_1" })),
}))
jest.mock("../gateways", () => ({ gatewayOf: jest.fn(() => ({ fetchStatus })) }))

import { inquireProviderCapture } from "../payment-capture-inquiry"

const pay = (provider_id: string, data: any = { account_id: "acc_1", provider_ref: "chg_1", reference: "payses_1", amount: 11, currency_code: "bhd" }) => ({ provider_id, data, amount: "11", currency_code: "bhd" })
const ok = { status: "captured", provider_ref: "chg_1", amount: 11, captured: 11, currency: "bhd", raw_status: "CAPTURED" }

describe("provider inquiry for an uncertain capture", () => {
  beforeEach(() => { fetchStatus.mockReset(); (global as any).__gw = "tap" })

  it("Tap sandbox: a captured charge for the exact amount and currency is captured", async () => {
    fetchStatus.mockResolvedValue(ok)
    expect(await inquireProviderCapture({}, pay("pp_tap-sandbox_sedra"))).toMatchObject({ state: "captured", provider_ref: "chg_1" })
    expect(fetchStatus).toHaveBeenCalledWith({}, "sandbox", "chg_1", expect.objectContaining({ reference: "payses_1" }))
  })
  it("a definitively failed or cancelled charge shows no capture", async () => {
    for (const raw of ["FAILED", "DECLINED", "RESTRICTED", "TIMEDOUT", "NOT_CAPTURED", "ABANDONED", "CANCELLED", "VOID"]) {
      const status = ["ABANDONED", "CANCELLED", "VOID"].includes(raw) ? "canceled" : "failed"
      fetchStatus.mockResolvedValue({ ...ok, status, captured: 0, raw_status: raw })
      expect(await inquireProviderCapture({}, pay("pp_tap-sandbox_sedra"))).toMatchObject({ state: "not_captured", detail: raw })
    }
  })
  it("a charge still pending, only authorised, or reported UNKNOWN by Tap is unknown (a later inquiry or a person decides), never not-captured", async () => {
    for (const [status, raw] of [["pending", "UNKNOWN"], ["pending", "INITIATED"], ["pending", "IN_PROGRESS"], ["pending", "PENDING"], ["authorized", "AUTHORIZED"], ["pending", "SOMETHING_NEW"]]) {
      fetchStatus.mockResolvedValue({ ...ok, status, captured: 0, raw_status: raw })
      expect((await inquireProviderCapture({}, pay("pp_tap-sandbox_sedra"))).state).toBe("unknown")
    }
  })
  it("CrediMax: an order the gateway does not know (NOT_FOUND) or one still initiated is unknown; a failed, declined or expired order shows no capture", async () => {
    ;(global as any).__gw = "credimax"
    for (const raw of ["NOT_FOUND", "INITIATED", "AUTHENTICATED", "VERIFIED"]) {
      fetchStatus.mockResolvedValue({ status: "pending", provider_ref: "o1", raw_status: raw })
      expect((await inquireProviderCapture({}, pay("pp_credimax-sandbox_sedra"))).state).toBe("unknown")
    }
    for (const raw of ["FAILED", "DECLINED", "AUTHENTICATION_UNSUCCESSFUL", "EXPIRED"]) {
      fetchStatus.mockResolvedValue({ status: "failed", provider_ref: "o1", raw_status: raw })
      expect((await inquireProviderCapture({}, pay("pp_credimax-sandbox_sedra"))).state).toBe("not_captured")
    }
  })
  it("a negative status the provider has not defined as final is unknown even when the adapter calls it failed", async () => {
    fetchStatus.mockResolvedValue({ status: "failed", provider_ref: "chg_1", raw_status: "REFERENCE_MISMATCH" })
    expect((await inquireProviderCapture({}, pay("pp_tap-sandbox_sedra"))).state).toBe("unknown")
    fetchStatus.mockResolvedValue({ status: "failed", provider_ref: "chg_1", raw_status: "BRAND_NEW_FAILURE" })
    expect((await inquireProviderCapture({}, pay("pp_tap-sandbox_sedra"))).state).toBe("unknown")
  })
  it("a captured answer carries the amount the provider took, so the caller can compare it with the attempt", async () => {
    fetchStatus.mockResolvedValue(ok)
    expect(await inquireProviderCapture({}, pay("pp_tap-sandbox_sedra"))).toMatchObject({ state: "captured", captured_amount: "11" })
  })
  it("another amount, another currency or a partial capture is unknown (never recorded, never closed as failed)", async () => {
    for (const bad of [{ amount: 10 }, { currency: "usd" }, { captured: 5 }]) {
      fetchStatus.mockResolvedValue({ ...ok, ...bad })
      expect((await inquireProviderCapture({}, pay("pp_tap-sandbox_sedra"))).state).toBe("unknown")
    }
  })
  it("a reference or result-indicator mismatch is unknown", async () => {
    fetchStatus.mockResolvedValue({ status: "failed", provider_ref: "chg_1", raw_status: "REFERENCE_MISMATCH" })
    expect((await inquireProviderCapture({}, pay("pp_tap-sandbox_sedra"))).state).toBe("unknown")
    fetchStatus.mockResolvedValue({ status: "failed", provider_ref: "x", raw_status: "RESULT_INDICATOR_MISMATCH" })
    expect((await inquireProviderCapture({}, pay("pp_credimax-sandbox_sedra"))).state).toBe("unknown")
  })
  it("an unreachable provider is unknown, never not-captured", async () => {
    fetchStatus.mockRejectedValue(Object.assign(new Error("Tap answered HTTP 503"), { name: "GatewayError" }))
    expect(await inquireProviderCapture({}, pay("pp_tap-sandbox_sedra"))).toMatchObject({ state: "unknown", detail: "inquiry_failed:GatewayError" })
  })
  it("BENEFIT: the server-side inquiry is pending confirmation, so an unconfirmed answer is unknown; a confirmed capture is captured", async () => {
    ;(global as any).__gw = "benefit"
    fetchStatus.mockResolvedValue({ status: "pending", provider_ref: "t1", raw_status: "INQUIRY_NOT_POSSIBLE" })
    expect(await inquireProviderCapture({}, pay("pp_benefit-sandbox_sedra"))).toMatchObject({ state: "unknown", detail: "benefit_inquiry_pending_confirmation" })
    fetchStatus.mockResolvedValue({ status: "pending", provider_ref: "t1", raw_status: "AWAITING_SERVER_CONFIRMATION" })
    expect((await inquireProviderCapture({}, pay("pp_benefit-sandbox_sedra"))).state).toBe("unknown")
    fetchStatus.mockResolvedValue(ok)
    expect((await inquireProviderCapture({}, pay("pp_benefit-sandbox_sedra"))).state).toBe("captured")
  })
  it("a live gateway mode is never contacted", async () => {
    expect(await inquireProviderCapture({}, pay("pp_tap_sedra"))).toMatchObject({ state: "unknown", detail: "live_provider_not_contacted" })
    expect(await inquireProviderCapture({}, pay("pp_credimax_sedra"))).toMatchObject({ state: "unknown" })
    expect(fetchStatus).not.toHaveBeenCalled()
  })
  it("missing session data is unknown; offline and sandbox providers hold no outside state", async () => {
    expect((await inquireProviderCapture({}, pay("pp_tap-sandbox_sedra", {}))).state).toBe("unknown")
    expect((await inquireProviderCapture({}, pay("pp_offline_sedra"))).state).toBe("not_captured")
    expect((await inquireProviderCapture({}, pay("pp_sedra_sandbox"))).state).toBe("not_captured")
    expect(fetchStatus).not.toHaveBeenCalled()
  })
})
