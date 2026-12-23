import fs from "fs"
import path from "path"
import { PaymentActions, PaymentWebhookEvents } from "@medusajs/framework/utils"
import { asSedraWebhook, isSedraWebhookCall, processWebhookAction, resolveWebhookLock } from "../payment-webhook-lock"
import paymentWebhookLocked, { config } from "../../../subscribers/payment-webhook-locked"
import { orderCreditKey } from "../order-credit-lock"
import { refundInProgress, refundLockKey } from "../refund-lock"

const target = { tenantId: "tnt_1", orderId: "order_1", paymentId: "pay_1", extraKeys: [refundLockKey("pay_1")] }
const ok = { action: PaymentActions.SUCCESSFUL, data: { session_id: "payses_1", amount: 5 } }

describe("payment webhooks: the state-changing step runs under the canonical locks", () => {
  it("takes the order key first and the payment key second, through the one helper, and runs the workflow inside", async () => {
    const calls: any[] = []
    let inside = false
    const lock: any = async (_c: any, tenantId: string, orderIds: any, fn: any, opts: any) => { calls.push({ tenantId, orderIds, opts }); inside = true; try { return await fn() } finally { inside = false } }
    const insideAtRun: boolean[] = []
    const r = await processWebhookAction({}, ok, { resolve: async () => target, lock, runWorkflow: async () => { insideAtRun.push(inside) } })
    expect(r).toBe("locked")
    expect(insideAtRun).toEqual([true])
    expect(calls).toEqual([{ tenantId: "tnt_1", orderIds: "order_1", opts: { extraKeys: ["sedra:refund:pay_1"] } }])
    expect(orderCreditKey("tnt_1", "order_1")).toBe("sedra:order-credit:tnt_1:order_1")
  })
  it("an unknown payment or order (no order yet) runs as before: no lock", async () => {
    const lock: any = jest.fn()
    const runWorkflow = jest.fn(async () => undefined)
    expect(await processWebhookAction({}, ok, { resolve: async () => null, lock, runWorkflow })).toBe("unlocked")
    expect(lock).not.toHaveBeenCalled()
    expect(runWorkflow).toHaveBeenCalledTimes(1)
  })
  it("ignored notifications (no session id, failed, unsupported, pending) take no lock and do nothing, like the stock handler", async () => {
    const lock: any = jest.fn(); const resolve = jest.fn(); const runWorkflow = jest.fn()
    for (const p of [{ action: PaymentActions.FAILED, data: { session_id: "", amount: 0 } }, { action: PaymentActions.SUCCESSFUL, data: {} }, { action: PaymentActions.NOT_SUPPORTED }, { action: PaymentActions.FAILED, data: { session_id: "payses_1" } }, { action: PaymentActions.PENDING, data: { session_id: "payses_1" } }, undefined]) {
      expect(await processWebhookAction({}, p, { resolve, lock, runWorkflow })).toBe("ignored")
    }
    expect([lock, resolve, runWorkflow].map((f) => f.mock.calls.length)).toEqual([0, 0, 0])
  })
  it("a lock wait timeout is the retryable 409 and the workflow never runs (the error is not swallowed)", async () => {
    const lock: any = async () => { throw refundInProgress() }
    const runWorkflow = jest.fn()
    await expect(processWebhookAction({}, ok, { resolve: async () => target, lock, runWorkflow })).rejects.toMatchObject({ details: { reason: "refund_in_progress", retryable: true } })
    expect(runWorkflow).not.toHaveBeenCalled()
  })
  it("a workflow failure inside the lock propagates", async () => {
    const lock: any = async (_c: any, _t: string, _o: any, fn: any) => fn()
    await expect(processWebhookAction({}, ok, { resolve: async () => target, lock, runWorkflow: async () => { throw new Error("boom") } })).rejects.toThrow("boom")
  })
  it("the resolver is read-only and returns null without a session id", async () => {
    expect(await resolveWebhookLock({}, "")).toBeNull()
  })
})

describe("the gate: only Sedra's locked subscriber gets an action from the providers", () => {
  it("is closed by default and open only inside asSedraWebhook, also across awaits", async () => {
    expect(isSedraWebhookCall()).toBe(false)
    await asSedraWebhook(async () => { await Promise.resolve(); expect(isSedraWebhookCall()).toBe(true) })
    expect(isSedraWebhookCall()).toBe(false)
  })
  it("the subscriber listens to the payment webhook event under its own id, validates through the payment service inside the gate, and rethrows failures", async () => {
    expect(config).toEqual({ event: PaymentWebhookEvents.WebhookReceived, context: { subscriberId: "sedra-payment-webhook-locked" } })
    let gate: boolean | null = null
    const warn = jest.fn()
    const container: any = { resolve: (k: string) => (k === "logger" ? { warn } : { getWebhookActionAndData: async () => { gate = isSedraWebhookCall(); return { action: PaymentActions.NOT_SUPPORTED } } }) }
    await paymentWebhookLocked({ event: { data: { provider: "x", payload: { data: {}, rawData: { type: "Buffer", data: [1] }, headers: {} } } }, container } as any)
    expect(gate).toBe(true)
    const bad: any = { resolve: (k: string) => (k === "logger" ? { warn } : { getWebhookActionAndData: async () => { throw new Error("provider down") } }) }
    await expect(paymentWebhookLocked({ event: { data: {} }, container: bad } as any)).rejects.toThrow("provider down")
  })
})

/**
 * Upgrade guard. Sedra's subscriber replaces the work of Medusa's stock `payment-webhook-handler` (it stays registered but the providers give it
 * nothing). If a Medusa upgrade changes the route or the stock subscriber, this fails until the change is read and the locked path follows it.
 */
describe("guard against the installed Medusa", () => {
  const medusa = path.dirname(require.resolve("@medusajs/medusa/package.json"))
  const read = (p: string) => fs.readFileSync(path.join(medusa, "dist", p), "utf8")
  it("the stock subscriber still does exactly: provider validation, the ignored actions, then processPaymentWorkflow", () => {
    const s = read("subscribers/payment-webhook.js")
    expect(s).toContain("paymentService.getWebhookActionAndData(input)")
    expect(s).toContain("!processedEvent.data?.session_id")
    for (const a of ["NOT_SUPPORTED", "CANCELED", "FAILED", "REQUIRES_MORE", "PENDING_AUTHORIZATION", "PENDING"]) expect(s).toContain(`PaymentActions.${a}`)
    expect(s).toContain("processPaymentWorkflowId")
    expect(s).toContain('subscriberId: "payment-webhook-handler"')
  })
  it("the stock route still only enqueues the webhook event (nothing is parsed in the request) and answers 200", () => {
    const r = read("api/hooks/payment/[provider]/route.js")
    expect(r).toContain("PaymentWebhookEvents.WebhookReceived")
    expect(r).toContain("eventBus.emit")
    expect(r).not.toContain("getWebhookActionAndData")
    expect(r).toContain("res.sendStatus(200)")
    expect(r).toContain("options.webhook_retries || 3")
  })
  it("no other inbound hook route exists in the installed Medusa", () => {
    const dir = path.join(medusa, "dist", "api", "hooks")
    expect(fs.readdirSync(dir).filter((f) => !f.includes(".")).sort()).toEqual(["payment"])
    expect(fs.readdirSync(path.join(dir, "payment"))).toEqual(["[provider]"])
  })
})
