import crypto from "crypto"
import FouladSandboxPaymentProvider from "../service"
import { asSedraWebhook } from "../../../lib/foulad/payment-webhook-lock"

const provider = new FouladSandboxPaymentProvider({ logger: console } as any, { webhookSecret: "whsec_test" })

describe("foulad-sandbox payment provider", () => {
  it("captures the success scenario like a hosted gateway purchase and declines the decline scenario", async () => {
    const init = await provider.initiatePayment({ amount: 12.5, currency_code: "bhd", data: {} } as any)
    expect(init.id).toMatch(/^sbx_/)
    expect((await provider.authorizePayment({ data: init.data } as any)).status).toBe("captured")
    expect((await provider.authorizePayment({ data: { ...init.data, scenario: "decline" } } as any)).status).toBe("error")
  })
  it("stays authorized when the flow captures later (capture: manual, e.g. a vending machine after dispensing)", async () => {
    const init = await provider.initiatePayment({ amount: 1, currency_code: "bhd", data: { capture: "manual" } } as any)
    expect(init.data).toMatchObject({ capture: "manual" })
    expect((await provider.authorizePayment({ data: init.data } as any)).status).toBe("authorized")
    expect((await provider.authorizePayment({ data: { capture: "manual", scenario: "pending", state: "authorized_by_webhook" } } as any)).status).toBe("authorized")
    expect((await provider.authorizePayment({ data: { scenario: "pending", state: "authorized_by_webhook" } } as any)).status).toBe("captured")
  })
  it("keeps pending payments pending until a webhook authorizes them", async () => {
    expect((await provider.authorizePayment({ data: { scenario: "pending" } } as any)).status).toBe("pending")
  })
  it("refuses over-refunds", async () => {
    await expect(provider.refundPayment({ amount: 20, data: { amount: 10, refunded: 0 } } as any)).rejects.toThrow(/exceeds/)
    const ok = await provider.refundPayment({ amount: 4, data: { amount: 10, refunded: 5 } } as any)
    expect(ok.data!.refunded).toBe(9)
  })
  it("verifies webhook signatures and ignores forged ones", async () => {
    const raw = JSON.stringify({ type: "payment.captured", session_id: "payses_1", amount: 5 })
    const sig = crypto.createHmac("sha256", "whsec_test").update(raw).digest("hex")
    const good = await asSedraWebhook(() => provider.getWebhookActionAndData({ data: JSON.parse(raw), rawData: raw, headers: { "x-foulad-sandbox-signature": sig } } as any))
    expect(good.action).toBe("captured")
    const bad = await asSedraWebhook(() => provider.getWebhookActionAndData({ data: JSON.parse(raw), rawData: raw, headers: { "x-foulad-sandbox-signature": "00" } } as any))
    expect(bad.action).toBe("failed")
    // Medusa's stock subscriber (outside Sedra's locked one) gets no action, even for a genuine signature.
    expect((await provider.getWebhookActionAndData({ data: JSON.parse(raw), rawData: raw, headers: { "x-foulad-sandbox-signature": sig } } as any)).action).toBe("not_supported")
  })
})
