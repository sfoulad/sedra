/**
 * D15 criterion 8: final-confirmation revalidation of prices, discounts, tax, delivery fees and stock (EN and AR), reconfirmation on any
 * change, idempotent completion and concurrency safety. Behind SEDRA_CUSTOMER_AUTH_V2 (off: nothing runs).
 */
const availability = jest.fn(async (..._a: any[]) => ({} as any))
jest.mock("@medusajs/framework/utils", () => ({ ...jest.requireActual("@medusajs/framework/utils"), getVariantAvailability: (...a: any[]) => availability(...a) }))
// Medusa's refresh path: recomputes the stored cart from the catalog (price lists), promotions and tax rates. The fake applies what "changed
// in the catalog" onto the stored cart when it runs, so a stale cart is only corrected by it.
let catalogChange: ((cart: any) => void) | null = null
const refresh = jest.fn(async (input: any) => { if (catalogChange) { catalogChange(cart); catalogChange = null } return input })
const refreshRuns = jest.fn((_args: any) => undefined)
jest.mock("@medusajs/medusa/core-flows", () => ({ refreshCartItemsWorkflow: () => ({ run: async (args: any) => { refreshRuns(args); return refresh(args.input) } }) }))
jest.mock("../onboarding/commercial-gate", () => ({ cartOfPaymentCollection: async (_c: any, id: string) => (id === "pc_1" ? "cart_1" : null) }))
let tenantRow: any = { id: "ten_1", settings: {} }
jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: async (_c: any, sc: string) => (sc === "sc_1" ? "ten_1" : null) } }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { CONFIRMATION_HEADER, assertStillConfirmed, changesBetween, checkoutRevalidationGuard, checkoutRevalidationSessionGuard, fingerprintOf, issueConfirmation, moneyAr, snapshotOfCart, verifyConfirmation } from "../checkout-confirmation"

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })

let cart: any
let orders: Record<string, string>
const baseCart = () => ({
  id: "cart_1", currency_code: "bhd", sales_channel_id: "sc_1", total: 13.2, subtotal: 12, discount_total: 0, tax_total: 1.2, shipping_total: 0,
  items: [{ id: "li_1", title: "Tea", variant_id: "var_1", quantity: 2, unit_price: 6, total: 12, variant: { manage_inventory: true, allow_backorder: false } }],
  shipping_methods: [{ id: "sm_1", shipping_option_id: "so_pickup", name: "Pickup", amount: 0 }], promotions: [], payment_collection: { amount: 13.2 },
})
const container = () => ({ resolve: (k: string) => {
  if (k === ContainerRegistrationKeys.QUERY) return { graph: async ({ entity, filters }: any) => entity === "order_cart" ? { data: orders[filters.cart_id] ? [{ order_id: orders[filters.cart_id] }] : [] } : { data: cart ? [JSON.parse(JSON.stringify(cart))] : [] } }
  if (k === "foulad_tenant") return { retrieveTenant: async () => tenantRow }
  throw new Error(`unexpected ${String(k)}`)
} }) as any
const hdr = (token?: string) => ({ [CONFIRMATION_HEADER]: token })

beforeEach(() => { process.env[FLAG] = "1"; catalogChange = null; tenantRow = { id: "ten_1", settings: {} }; refresh.mockClear(); refreshRuns.mockClear(); cart = baseCart(); orders = {}; availability.mockReset(); availability.mockResolvedValue({ var_1: { availability: 10 } }) })

describe("snapshot", () => {
  it("is exact to the currency's decimals and stable", () => {
    const a = snapshotOfCart(baseCart()), b = snapshotOfCart(baseCart())
    expect(a).toMatchObject({ total: "13.200", subtotal: "12.000", tax_total: "1.200", shipping_total: "0.000", payment_amount: "13.200" })
    expect(fingerprintOf(a)).toBe(fingerprintOf(b))
    expect(snapshotOfCart({ ...baseCart(), currency_code: "usd", total: 5.005 }).total).toBe("5.01")
  })
  it("the fingerprint moves with any confirmed field, not with the payment amount", () => {
    const a = snapshotOfCart(baseCart())
    for (const mod of [(c: any) => { c.items[0].unit_price = 6.5 }, (c: any) => { c.discount_total = 1 }, (c: any) => { c.tax_total = 1.5 }, (c: any) => { c.shipping_total = 1; c.shipping_methods[0].amount = 1 }, (c: any) => { c.total = 14 }, (c: any) => { c.promotions = [{ code: "X" }] }]) {
      const c = baseCart(); mod(c); expect(fingerprintOf(snapshotOfCart(c))).not.toBe(fingerprintOf(a))
    }
    const same = baseCart(); same.payment_collection.amount = 99
    expect(fingerprintOf(snapshotOfCart(same))).toBe(fingerprintOf(a))
  })
  it("flags lines the stock cannot cover (tracked inventory, no backorder) and ignores untracked or backorder variants", () => {
    const c = baseCart()
    expect(snapshotOfCart(c, { var_1: { availability: 1 } }).unavailable).toEqual([{ line_id: "li_1", variant_id: "var_1", requested: 2, available: 1 }])
    expect(snapshotOfCart(c, { var_1: { availability: 2 } }).unavailable).toEqual([])
    c.items[0].variant.allow_backorder = true
    expect(snapshotOfCart(c, { var_1: { availability: 0 } }).unavailable).toEqual([])
  })
})

describe("flag off", () => {
  it("guards pass straight through and the hook check does nothing", async () => {
    delete process.env[FLAG]
    const next = jest.fn()
    await checkoutRevalidationGuard({ params: { id: "cart_1" }, headers: {}, scope: container() } as any, {} as any, next)
    await checkoutRevalidationSessionGuard({ params: { id: "pc_1" }, headers: {}, scope: container() } as any, {} as any, next)
    expect(next).toHaveBeenCalledTimes(2)
    cart.payment_collection.amount = 1
    await expect(assertStillConfirmed(container(), "cart_1")).resolves.toBeUndefined()
  })
})

describe("confirmation tokens", () => {
  it("issues one token per fingerprint and customer (idempotent), and a new one when the cart changes", async () => {
    const a = await issueConfirmation(container(), "cart_1", "cus_1")
    expect((await issueConfirmation(container(), "cart_1", "cus_1")).token).toBe(a.token)
    expect(a).toMatchObject({ can_confirm: true, snapshot: { total: "13.200" } })
    cart.total = 14
    expect((await issueConfirmation(container(), "cart_1", "cus_1")).token).not.toBe(a.token)
  })
  it("cannot confirm while stock is short or the payment amount differs from the total", async () => {
    availability.mockResolvedValue({ var_1: { availability: 1 } })
    expect((await issueConfirmation(container(), "cart_1", "cus_1")).can_confirm).toBe(false)
    availability.mockResolvedValue({ var_1: { availability: 10 } })
    cart.payment_collection.amount = 10
    expect((await issueConfirmation(container(), "cart_1", "cus_1")).can_confirm).toBe(false)
  })
})

describe("verifyConfirmation", () => {
  const confirmed = async () => (await issueConfirmation(container(), "cart_1", "cus_1")).token
  it("nothing changed: passes, any number of times (the check itself is idempotent)", async () => {
    const t = await confirmed()
    await expect(verifyConfirmation(container(), "cart_1", "cus_1", t)).resolves.toMatchObject({ total: "13.200" })
    await expect(verifyConfirmation(container(), "cart_1", "cus_1", t)).resolves.toBeTruthy()
  })
  it("no token, an unknown token, another customer's or another cart's token: confirmation_required with a fresh confirmation (EN and AR)", async () => {
    const t = await confirmed()
    for (const [who, tok] of [["cus_1", undefined], ["cus_1", "sdr_cc_nope"], ["cus_2", t]] as const) {
      await expect(verifyConfirmation(container(), "cart_1", who, tok)).rejects.toMatchObject({ status: 409, details: { reason: "confirmation_required", confirmation: { token: expect.any(String), total: "13.200" } }, userMessage: { en: expect.stringContaining("confirm"), ar: expect.stringContaining("تأكيد") } })
    }
  })
  it("a price change: 409 total_changed, EN and AR text with both totals, the cause listed, a fresh confirmation, nothing charged", async () => {
    const t = await confirmed()
    cart.items[0].unit_price = 6.5; cart.items[0].total = 13; cart.subtotal = 13; cart.tax_total = 1.3; cart.total = 14.3; cart.payment_collection.amount = 14.3
    const e: any = await verifyConfirmation(container(), "cart_1", "cus_1", t).catch((x) => x)
    expect(e).toMatchObject({ status: 409, details: { reason: "total_changed", previous_total: "13.200", new_total: "14.300", currency_code: "bhd" } })
    expect(e.userMessage.en).toContain("BHD 13.200 to BHD 14.300")
    expect(e.userMessage.en).toContain("You have not been charged")
    expect(e.userMessage.ar).toContain("13.200 د.ب.")
    expect(e.userMessage.ar).toContain("14.300 د.ب.")
    expect(e.userMessage.ar).not.toMatch(/[٠-٩]/)
    expect(e.userMessage.ar).toContain("لم يتم خصم")
    expect(e.details.changes.map((c: any) => c.kind)).toEqual(expect.arrayContaining(["price", "tax"]))
    // The fresh confirmation works for the new total.
    expect(e.details.confirmation.total).toBe("14.300")
    await expect(verifyConfirmation(container(), "cart_1", "cus_1", e.details.confirmation.token)).resolves.toBeTruthy()
    // The old token never does again.
    await expect(verifyConfirmation(container(), "cart_1", "cus_1", t)).rejects.toMatchObject({ details: { reason: "total_changed" } })
  })
  it("a discount ending, a delivery fee change and tax each force reconfirmation, with their own explanation", async () => {
    for (const [mod, kind] of [
      [(c: any) => { c.discount_total = -1; c.total = 12.2 }, "discount"],
      [(c: any) => { c.shipping_total = 1.5; c.shipping_methods[0].amount = 1.5; c.total = 14.7 }, "delivery"],
      [(c: any) => { c.tax_total = 2; c.total = 14 }, "tax"],
    ] as const) {
      cart = baseCart(); const t = await confirmed(); mod(cart); cart.payment_collection.amount = cart.total
      const e: any = await verifyConfirmation(container(), "cart_1", "cus_1", t).catch((x) => x)
      expect(e.details.reason).toBe("total_changed")
      expect(e.details.changes.map((c: any) => c.kind)).toContain(kind)
    }
  })
  it("re-adding the same delivery option at submit (new method row, same option, name and fee) is no change: the confirmation still verifies", async () => {
    // The storefront posts /shipping-methods again when the shopper submits; Medusa replaces the method row, so its id changes.
    cart = baseCart(); const t = await confirmed()
    cart.shipping_methods = [{ id: "sm_2", shipping_option_id: "so_pickup", name: "Pickup", amount: 0 }]
    await verifyConfirmation(container(), "cart_1", "cus_1", t)
    expect(changesBetween(snapshotOfCart(baseCart()), snapshotOfCart(cart))).toEqual([])
  })
  it("a different delivery option at the same fee still forces reconfirmation", async () => {
    cart = baseCart(); const t = await confirmed()
    cart.shipping_methods = [{ id: "sm_2", shipping_option_id: "so_courier", name: "Courier", amount: 0 }]
    const e: any = await verifyConfirmation(container(), "cart_1", "cus_1", t).catch((x) => x)
    expect(e?.details?.reason).toBe("total_changed")
    expect(e.details.changes.map((c: any) => c.kind)).toContain("delivery")
  })
  it("stock sold out meanwhile: 409 stock_changed", async () => {
    const t = await confirmed()
    availability.mockResolvedValue({ var_1: { availability: 1 } })
    const e: any = await verifyConfirmation(container(), "cart_1", "cus_1", t).catch((x) => x)
    expect(e).toMatchObject({ status: 409, details: { reason: "stock_changed" } })
    expect(e.userMessage.ar).toContain("لم تعد متوفرة")
  })
  it("the payment amount must equal the revalidated total (cash on delivery and online alike)", async () => {
    const t = await confirmed()
    cart.payment_collection.amount = 12
    await expect(verifyConfirmation(container(), "cart_1", "cus_1", t)).rejects.toMatchObject({ details: { reason: "payment_amount_changed", payment_amount: "12.000", total: "13.200" } })
  })
  it("Arabic money is Western (ASCII) by default, BHD keeps 3 decimals and an ASCII point", () => {
    expect(moneyAr("1.800", "bhd")).toBe("1.800 د.ب.")
    expect(moneyAr("1.800", "bhd", "latin")).toBe("1.800 د.ب.")
    expect(changesBetween(snapshotOfCart(baseCart()), snapshotOfCart({ ...baseCart(), shipping_total: 2 }))[0].message.ar).toContain("0.000 د.ب.")
  })
  it("Arabic-Indic digits only when the business's numerals is arab", () => {
    expect(moneyAr("1.800", "bhd", "arab")).toBe("١.٨٠٠ د.ب.")
    expect(changesBetween(snapshotOfCart(baseCart()), snapshotOfCart({ ...baseCart(), shipping_total: 2 }), "arab")[0].message.ar).toContain("٠.٠٠٠ د.ب.")
    expect(changesBetween(snapshotOfCart(baseCart()), snapshotOfCart({ ...baseCart(), shipping_total: 2 }), "arab")[0].message.en).toContain("BHD 0.000")
  })
  it("the 409 total_changed message follows the business setting (arab, latin, unset, unknown)", async () => {
    for (const [settings, arab] of [[{ numerals: "arab" }, true], [{ numerals: "latin" }, false], [{}, false], [{ numerals: "bogus" }, false]] as const) {
      cart = baseCart(); tenantRow = { id: "ten_1", settings }
      const t = await confirmed()
      cart.items[0].unit_price = 6.5; cart.items[0].total = 13; cart.subtotal = 13; cart.tax_total = 1.3; cart.total = 14.3; cart.payment_collection.amount = 14.3
      const e: any = await verifyConfirmation(container(), "cart_1", "cus_1", t).catch((x) => x)
      expect(e.userMessage.ar).toContain(arab ? "١٣.٢٠٠ د.ب." : "13.200 د.ب.")
      expect(e.userMessage.ar).toContain(arab ? "١٤.٣٠٠ د.ب." : "14.300 د.ب.")
      expect(e.userMessage.en).toContain("BHD 13.200 to BHD 14.300")
      expect(e.details.changes.every((c: any) => (/[٠-٩]/.test(c.message.ar) ? arab : true))).toBe(true)
    }
  })
})

describe("guards (HTTP)", () => {
  const run = async (fn: any, id: string, token?: string, who: string | null = "cus_1", res: any = null) => {
    const r = res ?? { statusCode: 200, headersSent: false, once: jest.fn(), status: jest.fn(function (this: any) { return this }), json: jest.fn() }
    const next = jest.fn()
    await fn({ params: { id }, headers: hdr(token), auth_context: who ? { actor_type: "customer", actor_id: who } : undefined, scope: container() }, r, next)
    return { r, next }
  }
  it("completion without a valid confirmation is refused 409 and never reaches the order step", async () => {
    const { r, next } = await run(checkoutRevalidationGuard, "cart_1", undefined)
    expect(next).not.toHaveBeenCalled()
    expect(r.status).toHaveBeenCalledWith(409)
    expect(JSON.stringify(r.json.mock.calls[0][0])).toContain("confirmation_required")
  })
  it("completion with the confirmed snapshot passes; a changed cart is refused with the explanation", async () => {
    const t = (await issueConfirmation(container(), "cart_1", "cus_1")).token
    const ok = await runWithFinish(t)
    expect(ok.next).toHaveBeenCalled()
    cart.total = 15; cart.payment_collection.amount = 15
    const { r, next } = await run(checkoutRevalidationGuard, "cart_1", t)
    expect(next).not.toHaveBeenCalled()
    expect(r.status).toHaveBeenCalledWith(409)
    expect(JSON.stringify(r.json.mock.calls[0][0])).toContain("total_changed")
  })
  async function runWithFinish(token: string) {
    const handlers: Record<string, () => void> = {}
    const res: any = { headersSent: false, once: (e: string, f: () => void) => { handlers[e] = f }, status: jest.fn(() => res), json: jest.fn() }
    const next = jest.fn(() => { setTimeout(() => handlers.finish?.(), 0) })
    await checkoutRevalidationGuard({ params: { id: "cart_1" }, headers: hdr(token), auth_context: { actor_type: "customer", actor_id: "cus_1" }, scope: container() } as any, res, next)
    return { res, next }
  }
  it("idempotent completion: a cart that already has its order replays without a token and without revalidation", async () => {
    orders.cart_1 = "order_1"
    availability.mockRejectedValue(new Error("must not revalidate"))
    const { next, r } = await run(checkoutRevalidationGuard, "cart_1", undefined)
    expect(next).toHaveBeenCalled(); expect(r.status).not.toHaveBeenCalled()
  })
  it("two concurrent completions of one cart are serialized: the second waits for the first, then replays the order", async () => {
    const t = (await issueConfirmation(container(), "cart_1", "cus_1")).token
    const order: string[] = []
    const mk = (name: string) => {
      const handlers: Record<string, () => void> = {}
      const res: any = { headersSent: false, once: (e: string, f: () => void) => { handlers[e] = f }, status: jest.fn(() => res), json: jest.fn() }
      const next = jest.fn(() => { order.push(`${name}:next`); setTimeout(() => { if (name === "first") orders.cart_1 = "order_1"; order.push(`${name}:finish`); handlers.finish?.() }, 15) })
      return { res, next, call: () => checkoutRevalidationGuard({ params: { id: "cart_1" }, headers: hdr(t), auth_context: { actor_type: "customer", actor_id: "cus_1" }, scope: container() } as any, res, next) }
    }
    const a = mk("first"), b = mk("second")
    await Promise.all([a.call(), b.call()])
    expect(order.slice(0, 3)).toEqual(["first:next", "first:finish", "second:next"]) // the second only starts after the first one finished
    expect(b.res.status).not.toHaveBeenCalled() // replayed the existing order instead of being refused or ordering twice
  })
  it("payment-session creation also needs the confirmation (a gateway never takes money for a stale total); booking deposits are not cart checkouts", async () => {
    const t = (await issueConfirmation(container(), "cart_1", "cus_1")).token
    expect((await run(checkoutRevalidationSessionGuard, "pc_1", t)).next).toHaveBeenCalled()
    cart.items[0].unit_price = 7; cart.items[0].total = 14; cart.subtotal = 14; cart.total = 15.4; cart.tax_total = 1.4; cart.payment_collection.amount = 15.4
    const stale = await run(checkoutRevalidationSessionGuard, "pc_1", t)
    expect(stale.next).not.toHaveBeenCalled(); expect(stale.r.status).toHaveBeenCalledWith(409)
    expect((await run(checkoutRevalidationSessionGuard, "pc_booking", undefined)).next).toHaveBeenCalled()
  })
})

describe("the completion workflow hook (concurrent price change)", () => {
  it("aborts when the cart no longer matches what was confirmed, right before the order would be created", async () => {
    await issueConfirmation(container(), "cart_1", "cus_1")
    await expect(assertStillConfirmed(container(), "cart_1")).resolves.toBeUndefined()
    cart.total = 20; cart.payment_collection.amount = 20
    await expect(assertStillConfirmed(container(), "cart_1")).rejects.toThrow(/total_changed/)
  })
  it("a cart nobody confirmed (a payment webhook) only needs payment = total", async () => {
    await expect(assertStillConfirmed(container(), "cart_1")).resolves.toBeUndefined()
    cart.payment_collection.amount = 5
    await expect(assertStillConfirmed(container(), "cart_1")).rejects.toThrow(/payment_amount_changed/)
  })
})

describe("the stored cart is refreshed from authoritative data before anything is fingerprinted (payments blocker)", () => {
  const price = (c: any) => { c.items[0].unit_price = 7; c.items[0].total = 14; c.subtotal = 14; c.tax_total = 1.4; c.total = 15.4; c.payment_collection.amount = 15.4 }
  const promo = (c: any) => { c.promotions = []; c.discount_total = 0; c.total = 14.3; c.tax_total = 1.3; c.payment_collection.amount = 14.3 } // a promotion ended: discount gone
  const tax = (c: any) => { c.tax_total = 2.4; c.total = 14.4; c.payment_collection.amount = 14.4 } // the tax rate changed
  const base = () => { cart = baseCart(); cart.promotions = [{ code: "SAVE" }]; cart.discount_total = 1; cart.total = 12.2; cart.tax_total = 1.2; cart.payment_collection.amount = 12.2 }
  const cases: [string, (c: any) => void, string][] = [["catalog price", price, "price"], ["promotion", promo, "discount"], ["tax rate", tax, "tax"]]

  it("every revalidation runs Medusa's refresh first (forced), for the confirmation, the guard check and the completion hook", async () => {
    const t = (await issueConfirmation(container(), "cart_1", "cus_1")).token
    expect(refresh).toHaveBeenLastCalledWith({ cart_id: "cart_1", force_refresh: true })
    refresh.mockClear()
    await verifyConfirmation(container(), "cart_1", "cus_1", t)
    expect(refresh).toHaveBeenCalledWith({ cart_id: "cart_1", force_refresh: true })
    refresh.mockClear()
    await assertStillConfirmed(container(), "cart_1")
    expect(refresh).toHaveBeenCalledWith({ cart_id: "cart_1", force_refresh: true })
  })
  it("inside cart completion the refresh runs under the completion's cart lock (sub-workflow), elsewhere it takes the lock itself", async () => {
    // Regression (attempt 3, 2026-12-03): the hook's refresh tried to lock the cart the completion workflow already held and every
    // QA-mode completion failed with "Failed to acquire lock for key cart_...". As a sub-workflow its acquireLockStep is skipped.
    const t = (await issueConfirmation(container(), "cart_1", "cus_1")).token
    expect(refreshRuns.mock.calls.at(-1)?.[0].context).toBeUndefined()
    await verifyConfirmation(container(), "cart_1", "cus_1", t)
    expect(refreshRuns.mock.calls.at(-1)?.[0].context).toBeUndefined()
    await assertStillConfirmed(container(), "cart_1", "complete-cart:validate-key")
    expect(refreshRuns.mock.calls.at(-1)?.[0]).toMatchObject({ input: { cart_id: "cart_1", force_refresh: true }, context: { parentStepIdempotencyKey: "complete-cart:validate-key" } })
  })
  for (const [name, change, kind] of cases) {
    it(`${name} changes while the cart is untouched: reconfirmation is forced, with the EN and AR explanation`, async () => {
      base()
      const t = (await issueConfirmation(container(), "cart_1", "cus_1")).token
      catalogChange = change
      const e: any = await verifyConfirmation(container(), "cart_1", "cus_1", t).catch((x) => x)
      expect(e).toMatchObject({ status: 409, details: { reason: "total_changed" } })
      expect(e.details.changes.map((c: any) => c.kind)).toContain(kind)
      expect(e.userMessage.en).toMatch(/BHD \d+\.\d{3} to BHD \d+\.\d{3}/); expect(e.userMessage.en).toContain("You have not been charged")
      expect(e.userMessage.ar).toContain("د.ب."); expect(e.userMessage.ar).toContain("لم يتم خصم")
      expect(e.details.confirmation.token).toEqual(expect.any(String))
    })
    it(`${name}: the HTTP completion guard does not let the stale total through`, async () => {
      base()
      const t = (await issueConfirmation(container(), "cart_1", "cus_1")).token
      catalogChange = change
      const r: any = { headersSent: false, once: jest.fn(), status: jest.fn(() => r), json: jest.fn() }
      const next = jest.fn()
      await checkoutRevalidationGuard({ params: { id: "cart_1" }, headers: { [CONFIRMATION_HEADER]: t }, auth_context: { actor_type: "customer", actor_id: "cus_1" }, scope: container() } as any, r, next)
      expect(next).not.toHaveBeenCalled(); expect(r.status).toHaveBeenCalledWith(409)
    })
    it(`${name}: the completion hook aborts right before the order is created`, async () => {
      base()
      await issueConfirmation(container(), "cart_1", "cus_1")
      catalogChange = change
      await expect(assertStillConfirmed(container(), "cart_1")).rejects.toThrow(/total_changed/)
    })
  }
  it("without any catalog change the same confirmation still passes (no false reconfirmation)", async () => {
    base()
    const t = (await issueConfirmation(container(), "cart_1", "cus_1")).token
    await expect(verifyConfirmation(container(), "cart_1", "cus_1", t)).resolves.toBeTruthy()
  })
})
