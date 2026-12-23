import fs from "fs"
import path from "path"
import { PaymentActions, PaymentWebhookEvents } from "@medusajs/framework/utils"
import { asSedraWebhook, isSedraWebhookCall, processWebhookAction, resolveWebhookLock } from "../payment-webhook-lock"
import paymentWebhookLocked, { config } from "../../../subscribers/payment-webhook-locked"
import { LOCK_LOST_CAPABILITY, MAX_REEMITS, REEMIT_BUS_ATTEMPTS, RETRY_DELAYS_MS, RETRY_FIELD, attemptOf, isLockLost, nextReemit, onLockLost, withoutEnvelope } from "../payment-webhook-retry"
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

describe("a webhook that loses the lock is re-emitted with backoff and recorded when the last re-emit loses", () => {
  const data = { provider: "sedra_sandbox", payload: { data: { a: 1 }, rawData: { type: "Buffer", data: [1, 2] }, headers: { "x-sig": "s" } } }
  const mk = () => {
    const emit = jest.fn(async () => undefined); const create = jest.fn(async () => undefined); const warn = jest.fn(); const error = jest.fn()
    const container: any = { resolve: (k: string) => (k === "logger" ? { warn, error } : k === "event_bus" || k === Modules_EVENT_BUS ? { emit } : { createAuditLogs: create }) }
    return { emit, create, warn, error, container }
  }
  const Modules_EVENT_BUS = "event_bus"
  it("the schedule is 15 s, 1 min, 5 min, 15 min, 1 h: five re-emits, increasing", () => {
    expect(RETRY_DELAYS_MS).toEqual([15000, 60000, 300000, 900000, 3600000])
    expect(MAX_REEMITS).toBe(5)
    for (let i = 1; i < RETRY_DELAYS_MS.length; i++) expect(RETRY_DELAYS_MS[i]).toBeGreaterThan(RETRY_DELAYS_MS[i - 1])
  })
  it("the counter walks 0..5 and then stops; a malformed counter is the first delivery", () => {
    let d: any = data
    const seen: any[] = []
    for (let i = 0; i < 7; i++) { const n = nextReemit(d); seen.push(n); if (!n) break; d = { ...d, [RETRY_FIELD]: { attempt: n.attempt } } }
    expect(seen).toEqual([{ attempt: 1, delayMs: 15000 }, { attempt: 2, delayMs: 60000 }, { attempt: 3, delayMs: 300000 }, { attempt: 4, delayMs: 900000 }, { attempt: 5, delayMs: 3600000 }, null])
    for (const bad of [undefined, {}, { [RETRY_FIELD]: { attempt: -1 } }, { [RETRY_FIELD]: { attempt: 1.5 } }, { [RETRY_FIELD]: { attempt: "3" } }, { [RETRY_FIELD]: { attempt: 99 } }, { [RETRY_FIELD]: null }]) expect(attemptOf(bad)).toBe(0)
  })
  it("the envelope is removed before the payment service sees the data; the payload object is untouched", () => {
    const withField = { ...data, [RETRY_FIELD]: { attempt: 2 } }
    expect(withoutEnvelope(withField)).toEqual(data)
    expect(withoutEnvelope(withField).payload).toBe(data.payload)
    expect(withoutEnvelope(data)).toBe(data)
  })
  it("only the retryable refund_in_progress is a lock loss", () => {
    expect(isLockLost(refundInProgress())).toBe(true)
    expect(isLockLost(new Error("boom"))).toBe(false)
    expect(isLockLost({ details: { reason: "other" } })).toBe(false)
  })
  it("a lost lock re-emits the same event: same payload, the counter added, the delay, and nothing is written", async () => {
    const m = mk()
    expect(await onLockLost(m.container, data, "payses_1")).toBe("reemitted")
    expect(m.emit).toHaveBeenCalledTimes(1)
    expect(m.emit).toHaveBeenCalledWith({ name: PaymentWebhookEvents.WebhookReceived, data: { ...data, [RETRY_FIELD]: { attempt: 1 } } }, { delay: 15000, attempts: REEMIT_BUS_ATTEMPTS })
    expect(m.create).not.toHaveBeenCalled()
    await onLockLost(m.container, { ...data, [RETRY_FIELD]: { attempt: 4 } }, "payses_1")
    expect(m.emit.mock.calls[1]).toEqual([{ name: PaymentWebhookEvents.WebhookReceived, data: { ...data, [RETRY_FIELD]: { attempt: 5 } } }, { delay: 3600000, attempts: REEMIT_BUS_ATTEMPTS }])
  })
  it("after the last re-emit loses: no more emit, a structured error and a failed audit row with ids only", async () => {
    const m = mk()
    const r = await onLockLost(m.container, { ...data, [RETRY_FIELD]: { attempt: 5 } }, "payses_1", { target: async () => ({ tenantId: "tnt_1", orderId: "order_1", paymentId: "pay_1" }) })
    expect(r).toBe("recorded")
    expect(m.emit).not.toHaveBeenCalled()
    expect(m.error).toHaveBeenCalledTimes(1)
    expect(m.error.mock.calls[0][0]).toContain("LOCK_LOST_FINAL")
    expect(m.create).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: "tnt_1", capability: LOCK_LOST_CAPABILITY, status: "failed", error: "refund_in_progress", input_redacted: expect.objectContaining({ session_id: "payses_1", order_id: "order_1", payment_id: "pay_1" }) }))
    expect(JSON.stringify([m.error.mock.calls, m.create.mock.calls])).not.toMatch(/x-sig|rawData|Buffer/)
  })
  it("a failed re-emit or audit write is thrown (the bus retries the event), never swallowed", async () => {
    const m = mk(); m.emit.mockRejectedValueOnce(new Error("redis down"))
    await expect(onLockLost(m.container, data, "s")).rejects.toThrow("redis down")
    const m2 = mk(); m2.create.mockRejectedValueOnce(new Error("db down"))
    await expect(onLockLost(m2.container, { ...data, [RETRY_FIELD]: { attempt: 5 } }, "s", { target: async () => null })).rejects.toThrow("db down")
  })
  it("the subscriber re-emits on refund_in_progress instead of throwing, and still rethrows any other failure", async () => {
    const m = mk()
    let pgError: any = refundInProgress()
    const container: any = { resolve: (k: string) => (k === "logger" ? { warn: m.warn, error: m.error } : k === "event_bus" ? { emit: m.emit } : k === "__pg_connection__" ? { raw: async () => { throw pgError } } : { getWebhookActionAndData: async (i: any) => { expect(RETRY_FIELD in i).toBe(false); return { action: PaymentActions.SUCCESSFUL, data: { session_id: "payses_1", amount: 1 } } } }) }
    await paymentWebhookLocked({ event: { data: { ...data, [RETRY_FIELD]: { attempt: 2 } } }, container } as any)
    expect(m.emit).toHaveBeenCalledWith(expect.objectContaining({ data: { ...data, [RETRY_FIELD]: { attempt: 3 } } }), { delay: 300000, attempts: REEMIT_BUS_ATTEMPTS })
    pgError = new Error("boom")
    await expect(paymentWebhookLocked({ event: { data }, container } as any)).rejects.toThrow("boom")
    expect(m.emit).toHaveBeenCalledTimes(1)
  })
})
