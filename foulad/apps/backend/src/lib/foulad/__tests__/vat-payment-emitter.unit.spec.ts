jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../erp/feed", () => ({ erpFeedStatus: jest.fn() }))
jest.mock("../erp/outbox", () => ({ ...jest.requireActual("../erp/outbox"), erpEligible: jest.fn(async () => ({ ok: true })), enqueueErpEvent: jest.fn(async () => ({ status: "created", row: { event_id: "e", type: "vat.payment_recorded", status: "pending", payload: {}, meta: {} } })), findByEventId: jest.fn(async () => null) }))
import { enqueueErpEvent } from "../erp/outbox"
import { getCapability } from "../registry"
import "../capabilities/banking"
import { previewPurchasing, recordPurchasing, vatPaymentEmitterEnabled, VAT_PAYMENT_EMITTER_ENV } from "../erp/purchasing"
import { PROBES } from "../production-registry"
import { ENV } from "../production-registry-data"

/** Synthetic cases only: no provider data. The VAT payment emitter is fail closed and gates preview, handler and the emit branch. */
const input = { date: "2026-10-15", direction: "pay", amount: "12.500", period_start: "2026-07-01", period_end: "2026-09-30", return_reference: "SYN-RET-Q3" }
// A container whose only query answers the "filed return" lookup (and the closed-period lookups) from `filed`.
const container = (filed: boolean) => ({ resolve: () => ({ raw: async (q: string) => ({ rows: filed && /vat\.period_closed/.test(q) ? [{ event_id: "vat_filed_1" }] : [] }) }) })
const ctx = (filed = true): any => ({ container: container(filed), tenantId: "ten_syn1", actor: { type: "user", id: "usr_1" }, idempotencyKey: "approval-key-0001", requestId: "r1" })
const refusal = async (fn: () => Promise<unknown>) => { try { await fn(); return null } catch (e: any) { return { code: e.code, reason: e.details?.reason } } }
const ON = { [VAT_PAYMENT_EMITTER_ENV]: "1" } as NodeJS.ProcessEnv

describe("SEDRA_ERP_VAT_PAYMENT_EMITTER (default off, fail closed)", () => {
  const saved = process.env[VAT_PAYMENT_EMITTER_ENV]
  beforeEach(() => { delete process.env[VAT_PAYMENT_EMITTER_ENV]; (enqueueErpEvent as jest.Mock).mockClear() })
  afterAll(() => { if (saved === undefined) delete process.env[VAT_PAYMENT_EMITTER_ENV]; else process.env[VAT_PAYMENT_EMITTER_ENV] = saved })

  it("is off unless exactly an on value is set, and is registered with an off code default", () => {
    expect(vatPaymentEmitterEnabled({})).toBe(false)
    for (const v of ["", "0", "false", "off", "maybe"]) expect(vatPaymentEmitterEnabled({ [VAT_PAYMENT_EMITTER_ENV]: v })).toBe(false)
    for (const v of ["1", "true", "ON", "yes"]) expect(vatPaymentEmitterEnabled({ [VAT_PAYMENT_EMITTER_ENV]: v })).toBe(true)
    expect(ENV[VAT_PAYMENT_EMITTER_ENV]?.kind).toBe("activation")
    expect(PROBES[VAT_PAYMENT_EMITTER_ENV]()).toBe("off")
  })
  it("the capability refuses preview and handler when unset, and enqueues nothing", async () => {
    const cap: any = getCapability("finance.vat.record_payment")
    expect(cap.humanApproval).toBe(true)
    expect(await refusal(() => cap.preview(ctx(), input))).toEqual({ code: "conflict", reason: "vat_payment_disabled" })
    expect(await refusal(() => cap.handler(ctx(), input))).toEqual({ code: "conflict", reason: "vat_payment_disabled" })
    expect(await refusal(() => previewPurchasing(ctx(), "vat.payment_recorded", input, {}))).toEqual({ code: "conflict", reason: "vat_payment_disabled" })
    expect(await refusal(() => recordPurchasing(ctx(), "vat.payment_recorded", input, {}))).toEqual({ code: "conflict", reason: "vat_payment_disabled" })
    expect(enqueueErpEvent).not.toHaveBeenCalled()
  })
  it("other purchasing events are not affected by the flag", async () => {
    expect(await refusal(() => previewPurchasing(ctx(false), "vat.period_closed", { period_start: "2026-07-01", period_end: "2026-09-30", return_reference: "SYN-RET-Q3" }, {}))).toBeNull()
    expect(await refusal(() => previewPurchasing(ctx(true), "vat.period_closed", { period_start: "2026-07-01", period_end: "2026-09-30", return_reference: "SYN-RET-Q3" }, {}))).toEqual({ code: "conflict", reason: "period_overlap" })
  })
  it("with the flag on, a filed return previews and enqueues with the vat.period_closed dependency", async () => {
    const p: any = await previewPurchasing(ctx(true), "vat.payment_recorded", input, ON)
    expect(p.would_enqueue.waits_for).toEqual(["vat_filed_1"])
    await recordPurchasing(ctx(true), "vat.payment_recorded", input, ON)
    expect(enqueueErpEvent).toHaveBeenCalledTimes(1)
    expect((enqueueErpEvent as jest.Mock).mock.calls[0][1]).toMatchObject({ type: "vat.payment_recorded", dependsOn: ["vat_filed_1"] })
  })
  it("with the flag on, vat_period_not_filed and vat_payment_date are still refused (nothing enqueued)", async () => {
    expect(await refusal(() => previewPurchasing(ctx(false), "vat.payment_recorded", input, ON))).toEqual({ code: "unprocessable", reason: "vat_period_not_filed" })
    expect(await refusal(() => recordPurchasing(ctx(false), "vat.payment_recorded", input, ON))).toEqual({ code: "unprocessable", reason: "vat_period_not_filed" })
    expect(await refusal(() => recordPurchasing(ctx(true), "vat.payment_recorded", { ...input, date: "2026-09-30" }, ON))).toEqual({ code: "unprocessable", reason: "vat_payment_date" })
    expect(enqueueErpEvent).not.toHaveBeenCalled()
  })
})
