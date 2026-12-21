/**
 * Complete the order for a captured payment (payments.paid_session.complete, owner decision 2026-12-21).
 * Fake container, no database, no network, no provider call. Every blocked case must leave the session unordered,
 * record a reconciliation_required event, and never call a refund, a capture or the completion workflow.
 */
const status = jest.fn()
const refund = jest.fn()
const completeRun = jest.fn()
const recordEvent = jest.fn(async () => undefined)
const events: any[] = []
const setMeta = jest.fn(async () => true)
jest.mock("../gateways", () => ({ gatewayOf: () => ({ fetchStatus: (...a: any[]) => status(...a), refund }), redact: (s: string) => s.replace(/secret\w*/g, "[redacted]") }))
jest.mock("../gateway-runtime", () => ({
  accountById: async (_c: any, id: string) => ({ id, tenant_id: id === "mpa_other" ? "ten_2" : "ten_1", mode: "sandbox" }),
  credentialsOf: () => ({}), lastReturn: async () => undefined,
  recordEvent: (...a: any[]) => { (recordEvent as any)(...a); events.unshift({ kind: a[2], detail: a[3], created_at: new Date() }); return Promise.resolve() },
  sessionEvents: async (_c: any, _t: string, _a: string, sid: string, kinds: string[]) => events.filter((e) => kinds.includes(e.kind) && e.detail.session_id === sid).slice(0, 1),
}))
jest.mock("../order-metadata", () => ({ setOrderMetadataKey: (...a: any[]) => (setMeta as any)(...a) }))
jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: async (_c: any, sc: string) => (sc === "sc_other" ? "ten_2" : "ten_1") } }))
jest.mock("@medusajs/medusa/core-flows", () => ({ completeCartWorkflow: () => ({ run: (...a: any[]) => completeRun(...a) }), refreshCartItemsWorkflow: () => ({ run: jest.fn() }) }))
jest.mock("@medusajs/framework/utils", () => ({ ...jest.requireActual("@medusajs/framework/utils"), getVariantAvailability: async () => ({ var_1: { availability: stock.var_1 } }) }))
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { assessPaidSession, completePaidSession, verifyCapture } from "../paid-session"
import { paidWithoutOrder } from "../reconciliation"

let stock: Record<string, number> = { var_1: 10 }
let orders: Record<string, string> = {}
let cart: any
let session: any
let payments: any[]
const baseCart = () => ({ id: "cart_1", currency_code: "bhd", sales_channel_id: "sc_1", total: 5, subtotal: 5, discount_total: 0, tax_total: 0, shipping_total: 0,
  items: [{ id: "li_1", title: "x", variant_id: "var_1", quantity: 2, unit_price: 2.5, total: 5, variant: { manage_inventory: true, allow_backorder: false } }],
  shipping_methods: [], promotions: [], payment_collection: { amount: 5, currency_code: "bhd" } })
const baseSession = () => ({ id: "payses_1", provider_id: "pp_benefit-sandbox_sedra", amount: 5, currency_code: "bhd", payment_collection_id: "paycol_1",
  data: { gateway: "benefit", tenant_id: "ten_1", account_id: "mpa_1", provider_ref: "ref_1", reference: "payses_1" } })
const container = () => ({
  resolve: (k: string) => {
    if (k === Modules.PAYMENT) return { listPaymentSessions: async (f: any) => (session && session.id === f.id ? [session] : []), listPayments: async () => payments }
    if (k === ContainerRegistrationKeys.PG_CONNECTION) return { raw: async () => ({ rows: [{ cart_id: "cart_1" }] }) }
    if (k === ContainerRegistrationKeys.QUERY) return { graph: async ({ entity }: any) => entity === "order_cart" ? { data: orders.cart_1 ? [{ order_id: orders.cart_1 }] : [] } : entity === "cart" ? { data: cart ? [cart] : [] } : { data: [{ id: "order_1", display_id: 7, total: cart?.total ?? 5, currency_code: "bhd" }] } }
    throw new Error(`no ${k}`)
  },
}) as any
const captured = (over: any = {}) => ({ status: "captured", provider_ref: "ref_1", amount: 5, captured: 5, currency: "bhd", raw_status: "CAPTURED", ...over })
const by = { type: "user", id: "usr_1" }

beforeEach(() => {
  status.mockReset(); refund.mockReset(); completeRun.mockReset(); recordEvent.mockClear(); setMeta.mockClear(); events.length = 0
  stock = { var_1: 10 }; orders = {}; cart = baseCart(); session = baseSession(); payments = []
  status.mockResolvedValue(captured())
  completeRun.mockImplementation(async () => { orders.cart_1 = "order_1"; return { result: {} } })
})
const noMoney = () => { expect(refund).not.toHaveBeenCalled() }

describe("verifyCapture (strict, as checkout's authorizePayment)", () => {
  const s = { id: "x", amount: 5, currency_code: "bhd", data: { provider_ref: "ref_1" } }
  it("accepts exactly captured, equal amounts, same currency and reference", () => expect(verifyCapture(s, captured())).toBeNull())
  it.each([
    ["pending", { status: "pending" }, "provider_unconfirmed"],
    ["refunded in the portal", { status: "refunded" }, "provider_unconfirmed"],
    ["partially refunded", { status: "partially_refunded" }, "provider_unconfirmed"],
    ["another provider reference", { provider_ref: "other" }, "provider_unconfirmed"],
    ["captured less", { captured: 4 }, "amount_mismatch"],
    ["amount differs", { amount: 6 }, "amount_mismatch"],
    ["no captured figure", { captured: undefined }, "amount_mismatch"],
    ["other currency", { currency: "sar" }, "currency_mismatch"],
  ])("blocks %s", (_n, over, reason) => expect(verifyCapture(s, captured(over))?.reason).toBe(reason))
})

describe("payments.paid_session.complete", () => {
  it("places the order once through the completion workflow and records who and when", async () => {
    const out: any = await completePaidSession(container(), "ten_1", "payses_1", by)
    expect(out).toMatchObject({ completed: true, already_completed: false, order_id: "order_1", total: "5.000", total_matches_paid: true })
    expect(completeRun).toHaveBeenCalledTimes(1)
    expect(completeRun).toHaveBeenCalledWith({ input: { id: "cart_1" } })
    expect(setMeta).toHaveBeenCalledWith(expect.anything(), "order_1", "paid_session_recovery", expect.objectContaining({ session_id: "payses_1", completed_by: "user:usr_1", paid_amount: "5.000" }))
    expect(events.map((e) => e.kind)).toEqual(["order_completed_from_paid_session"])
    noMoney()
  })

  it("is idempotent: a second run returns the same order and does not run the workflow again", async () => {
    await completePaidSession(container(), "ten_1", "payses_1", by)
    const again: any = await completePaidSession(container(), "ten_1", "payses_1", by)
    expect(again).toMatchObject({ completed: false, already_completed: true, order_id: "order_1" })
    expect(completeRun).toHaveBeenCalledTimes(1)
  })

  it("replays an order that a concurrent completion already placed, without the workflow", async () => {
    orders.cart_1 = "order_9"
    const out: any = await completePaidSession(container(), "ten_1", "payses_1", by)
    expect(out).toMatchObject({ already_completed: true, order_id: "order_9" })
    expect(completeRun).not.toHaveBeenCalled()
    expect(status).not.toHaveBeenCalled()
  })

  const blockedCase = async (reason: string, expectDetails?: any) => {
    await expect(completePaidSession(container(), "ten_1", "payses_1", by)).rejects.toMatchObject({ code: "conflict", details: expect.objectContaining({ reason, state: "reconciliation_required" }), message: expect.stringContaining(`Reason: ${reason}`) })
    expect(completeRun).not.toHaveBeenCalled()
    noMoney()
    const e = events.find((x) => x.kind === "reconciliation_required")
    expect(e.detail).toMatchObject({ session_id: "payses_1", reason, message: { en: expect.any(String), ar: expect.any(String) } })
    if (expectDetails) expect(e.detail.details).toMatchObject(expectDetails)
  }

  it("stock gone: reconciliation_required stock_unavailable, no order, no refund", async () => { stock.var_1 = 1; await blockedCase("stock_unavailable", { lines: [{ requested: 2, available: 1 }] }) })
  it("wrong captured amount: amount_mismatch", async () => { status.mockResolvedValue(captured({ captured: 4 })); await blockedCase("amount_mismatch") })
  it("wrong currency at the provider: currency_mismatch", async () => { status.mockResolvedValue(captured({ currency: "sar" })); await blockedCase("currency_mismatch") })
  it("provider says pending: provider_unconfirmed", async () => { status.mockResolvedValue(captured({ status: "pending" })); await blockedCase("provider_unconfirmed") })
  it("provider unreachable: provider_unconfirmed, error redacted", async () => { status.mockRejectedValue(new Error("down secret123")); await blockedCase("provider_unconfirmed"); expect(JSON.stringify(events)).not.toMatch(/secret123/) })
  it("cart total changed since payment: cart_changed, prices untouched", async () => { cart.total = 6; await blockedCase("cart_changed", { cause: "total_differs", paid: "5.000", cart_total: "6.000" }) })
  it("payment collection amount differs: cart_changed", async () => { cart.payment_collection.amount = 4; await blockedCase("cart_changed") })
  it("cart currency differs: currency_mismatch", async () => { cart.currency_code = "sar"; await blockedCase("currency_mismatch") })
  it("cart deleted: cart_changed", async () => { cart = null; await blockedCase("cart_changed", { cause: "cart_missing" }) })

  it("a rule refusing completion (hook) is recorded as completion_refused, never retried, no refund call", async () => {
    completeRun.mockRejectedValue(new Error("Website is offline. Reason: website_unpublished secret999"))
    await expect(completePaidSession(container(), "ten_1", "payses_1", by)).rejects.toMatchObject({ details: expect.objectContaining({ reason: "completion_refused" }) })
    expect(completeRun).toHaveBeenCalledTimes(1)
    expect(events.find((x) => x.kind === "reconciliation_required").detail.details).toMatchObject({ refusal: "website_unpublished" })
    expect(JSON.stringify(events)).not.toMatch(/secret999/)
    noMoney()
  })

  it("the same blocked outcome is recorded once, a changed outcome adds a row", async () => {
    stock.var_1 = 1
    for (let n = 0; n < 3; n++) await completePaidSession(container(), "ten_1", "payses_1", by).catch(() => undefined)
    expect(events.filter((e) => e.kind === "reconciliation_required")).toHaveLength(1)
    stock.var_1 = 10; cart.total = 6
    await completePaidSession(container(), "ten_1", "payses_1", by).catch(() => undefined)
    expect(events.filter((e) => e.kind === "reconciliation_required")).toHaveLength(2)
  })

  it("another business's session is not found and nothing is recorded or read from the provider", async () => {
    await expect(completePaidSession(container(), "ten_2", "payses_1", by)).rejects.toMatchObject({ code: "not_found" })
    expect(status).not.toHaveBeenCalled(); expect(events).toHaveLength(0); expect(completeRun).not.toHaveBeenCalled()
  })
  it("a payment account of another business is not found", async () => {
    session.data.account_id = "mpa_other"
    await expect(completePaidSession(container(), "ten_1", "payses_1", by)).rejects.toMatchObject({ code: "not_found" })
    expect(status).not.toHaveBeenCalled(); expect(completeRun).not.toHaveBeenCalled()
  })
  it("a cart of another business's sales channel is not found", async () => {
    cart.sales_channel_id = "sc_other"
    await expect(completePaidSession(container(), "ten_1", "payses_1", by)).rejects.toMatchObject({ code: "not_found" })
    expect(completeRun).not.toHaveBeenCalled()
  })
  it("an offline or unknown session is not found; a session that already has a payment is refused", async () => {
    session.provider_id = "pp_offline_sedra"
    await expect(completePaidSession(container(), "ten_1", "payses_1", by)).rejects.toMatchObject({ code: "not_found" })
    session = baseSession(); payments = [{ id: "pay_1" }]
    await expect(completePaidSession(container(), "ten_1", "payses_1", by)).rejects.toMatchObject({ code: "conflict", details: { reason: "payment_already_recorded" } })
    expect(completeRun).not.toHaveBeenCalled()
  })

  it("assess (the preview) writes nothing", async () => {
    stock.var_1 = 1
    const a: any = await assessPaidSession(container(), "ten_1", "payses_1")
    expect(a).toMatchObject({ state: "blocked", reason: "stock_unavailable" })
    expect(events).toHaveLength(0); expect(recordEvent).not.toHaveBeenCalled(); expect(completeRun).not.toHaveBeenCalled()
  })
})

describe("finance.reconciliation shows the reconciliation state", () => {
  it("adds the blocked reason and the latest reconciliation_required record to the item", async () => {
    events.unshift({ kind: "reconciliation_required", detail: { session_id: "payses_1", reason: "stock_unavailable", message: { en: "e", ar: "a" } }, created_at: new Date("2026-12-01T11:00:00Z") })
    status.mockResolvedValue(captured({ captured: 4 }))
    const raw = jest.fn(async () => ({ rows: [{ id: "payses_1", provider_id: "pp_benefit-sandbox_sedra", amount: "5.000", currency_code: "bhd", created_at: "2026-12-01T10:00:00Z", cart_id: "cart_1", data: baseSession().data }] }))
    const c: any = { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? { raw } : {}) }
    const [item] = await paidWithoutOrder(c, "ten_1", { from: new Date("2026-11-01"), to: new Date("2026-12-02"), now: new Date("2026-12-01T12:00:00Z") })
    expect(item).toMatchObject({ amount_matches: false, complete_with: "payments.paid_session.complete", blocked: { reason: "amount_mismatch" }, reconciliation: { state: "reconciliation_required", reason: "stock_unavailable" } })
  })
})
