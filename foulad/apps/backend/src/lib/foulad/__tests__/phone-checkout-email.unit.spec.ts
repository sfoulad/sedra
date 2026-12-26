/**
 * A phone session on an account older than its sign-in never sends order or payment mail to the account's older email
 * (owner decision 2026-11-30). In-memory modules; the guards are the ones registered in api/middlewares.ts.
 */
import jwt from "jsonwebtoken"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../onboarding/commercial-gate", () => ({ cartOfPaymentCollection: async (_c: any, id: string) => (id === "paycol_nocart" ? null : "cart_1") }))
import { assertCartEmailAllowed, markSessionEmail, phoneCartTransfer, phoneCheckoutEmailGuard } from "../phone-checkout-email"
import { phoneSessionCartRedaction } from "../step-up"
import middlewares from "../../../api/middlewares"
// Legacy (opt-out) path: sign-in-first is the code default now (owner 2026-12-05), so these tests pin SEDRA_CUSTOMER_AUTH_V2=0.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

const SECRET = "s".repeat(32)
const OLD_EMAIL = "previous.owner@example.com"
const now = () => Math.floor(Date.now() / 1000)

function world(o: { accountCreated?: Date; cacheDown?: boolean; sessions?: string[] } = {}) {
  const carts: Record<string, any> = { cart_1: { id: "cart_1", email: OLD_EMAIL, customer_id: "cus_1" } } // Medusa copied the account email at attach
  const cache = new Map<string, any>()
  const pis = [{ id: "pi_p", provider: "sedra_phone", entity_id: "fb", auth_identity_id: "ai_phone", customer_id: "cus_1", user_metadata: {}, created_at: new Date() }]
  const container = {
    resolve: (k: string) => ({
      [ContainerRegistrationKeys.QUERY]: { graph: async () => ({ data: [{ id: "cart_1", payment_collection: { payment_sessions: (o.sessions ?? []).map((status) => ({ status })) } }] }) },
      [Modules.CART]: { listCarts: async (f: any) => [carts[f.id]].filter(Boolean), updateCarts: jest.fn(async (id: string, u: any) => Object.assign(carts[id], u)) },
      [Modules.CUSTOMER]: { listCustomers: async () => [{ id: "cus_1", email: OLD_EMAIL, created_at: o.accountCreated ?? new Date(Date.now() - 30 * 864e5) }] },
      [Modules.CACHE]: o.cacheDown
        ? { get: async () => { throw new Error("redis down") }, set: async () => { throw new Error("redis down") }, invalidate: async () => undefined }
        : { get: async (k: string) => cache.get(k) ?? null, set: async (k: string, v: any) => { cache.set(k, v) }, invalidate: async (k: string) => { cache.delete(k) } },
      [ContainerRegistrationKeys.PG_CONNECTION]: { raw: async (_s: string, a: any[]) => ({ rows: pis.filter((p) => p.customer_id === a[0]) }) },
    } as any)[k],
  }
  return { container, carts }
}
const phone = { authorization: `Bearer ${jwt.sign({ actor_id: "cus_1", actor_type: "customer", auth_identity_id: "ai_phone", sedra_amr: "phone", auth_time: now() - 60, sf_since: now() - 60 }, SECRET)}` }
const strong = { authorization: `Bearer ${jwt.sign({ actor_id: "cus_1", actor_type: "customer", auth_identity_id: "ai_code", sedra_amr: "email_code", auth_time: now() - 60 }, SECRET)}` }
/**
 * Runs a middleware; when it calls next(), `route` plays the Medusa route (status and answer), like the real chain.
 */
async function run(mw: any, w: any, headers: any, opts: { params?: any; body?: any; aiId?: string; route?: (req: any) => { status?: number; body: any } } = {}) {
  const req: any = { scope: w.container, headers, params: opts.params ?? {}, body: opts.body ?? {}, auth_context: { actor_type: "customer", actor_id: "cus_1", auth_identity_id: opts.aiId ?? "ai_phone" } }
  const res: any = { statusCode: 200, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this } }
  const next = jest.fn(() => { if (opts.route) { const r = opts.route(req); if (r.status) res.status(r.status); res.json(r.body) } })
  await mw(req, res, next)
  await new Promise((r) => setTimeout(r, 5))
  return { req, res, next }
}
/** Medusa's cart update: stores the email and answers with the cart. */
const updateRoute = (w: any) => (req: any) => { w.carts.cart_1.email = req.body.email; return { body: { cart: { ...w.carts.cart_1 } } } }
/** What Medusa's completion does with the cart email: it becomes the order's (and the confirmation's) recipient. */
const placeOrder = (w: any) => ({ email: w.carts.cart_1.email })

describe("phone session checkout email", () => {
  it("an older account's email on the cart is cleared before completion; the order goes to the email the session supplies", async () => {
    const w = world()
    const refused = await run(phoneCheckoutEmailGuard("cart"), w, phone, { params: { id: "cart_1" } })
    expect([refused.res.statusCode, refused.res.body.reason, refused.next.mock.calls.length]).toEqual([400, "checkout_email_required", 0])
    expect(w.carts.cart_1.email).toBeNull()
    // The shopper enters an email at checkout (Medusa's cart update stores it).
    await run(markSessionEmail(), w, phone, { params: { id: "cart_1" }, body: { email: " Me.Now@example.com" }, route: updateRoute(w) })
    const ok = await run(phoneCheckoutEmailGuard("cart"), w, phone, { params: { id: "cart_1" } })
    expect(ok.next).toHaveBeenCalled()
    const order = placeOrder(w)
    expect(order.email).not.toBe(OLD_EMAIL)
    expect(order.email).toBe(" Me.Now@example.com")
  })
  it("the same rule before a payment session starts (the provider never gets the older email)", async () => {
    const w = world()
    const r = await run(phoneCheckoutEmailGuard("payment_collection"), w, phone, { params: { id: "paycol_1" } })
    expect([r.res.statusCode, w.carts.cart_1.email]).toEqual([400, null])
  })
  it("an email the session itself typed (even the account's) is kept", async () => {
    const w = world()
    await run(markSessionEmail(), w, phone, { params: { id: "cart_1" }, body: { email: OLD_EMAIL }, route: updateRoute(w) })
    expect((await run(phoneCheckoutEmailGuard("cart"), w, phone, { params: { id: "cart_1" } })).next).toHaveBeenCalled()
    expect(w.carts.cart_1.email).toBe(OLD_EMAIL)
  })
  it("other sessions and accounts created in this phone session are not affected", async () => {
    const w = world()
    expect((await run(phoneCheckoutEmailGuard("cart"), w, strong, { params: { id: "cart_1" }, aiId: "ai_code" })).next).toHaveBeenCalled()
    const fresh = world({ accountCreated: new Date(Date.now() - 10e3) })
    expect((await run(phoneCheckoutEmailGuard("cart"), fresh, phone, { params: { id: "cart_1" } })).next).toHaveBeenCalled()
    expect(fresh.carts.cart_1.email).toBe(OLD_EMAIL)
  })
  it("is registered after the checkout sign-in policy on completion and payment sessions, and on cart writes", () => {
    const routes = (middlewares as any).routes
    const chain = (matcher: string) => routes.filter((r: any) => r.matcher === matcher && r.methods?.includes("POST")).flatMap((r: any) => r.middlewares ?? []).map((f: any) => f.name)
    const complete = chain("/store/carts/:id/complete")
    expect(complete.indexOf("checkoutSignInGuard")).toBeGreaterThan(-1)
    expect(complete.length).toBeGreaterThan(complete.indexOf("checkoutSignInGuard") + 1)
    expect(chain("/store/carts").length).toBeGreaterThan(0)
    expect(chain("/store/carts/:id").length).toBeGreaterThan(0)
    expect(chain("/store/carts/:id/customer").length).toBeGreaterThan(0)
  })
})

describe("review fixes: the provider, webhook completion, cart transfer, records", () => {
  it("a payment session of a restricted phone session is created without the account: the provider only gets the cart email", async () => {
    const w = world()
    await run(markSessionEmail(), w, phone, { params: { id: "cart_1" }, body: { email: "me.now@example.com" }, route: updateRoute(w) })
    const { req, next } = await run(phoneCheckoutEmailGuard("payment_collection"), w, phone, { params: { id: "paycol_1" }, body: { provider_id: "pp_x", data: { return_url: "https://shop.example/r" } } })
    expect(next).toHaveBeenCalled()
    expect(req.auth_context.actor_id).toBeUndefined()
    expect(req.body.data).toEqual({ return_url: "https://shop.example/r", email: "me.now@example.com" })
    // A strong session keeps its account context.
    const s = await run(phoneCheckoutEmailGuard("payment_collection"), w, strong, { params: { id: "paycol_1" }, body: { data: {} }, aiId: "ai_code" })
    expect(s.req.auth_context.actor_id).toBe("cus_1")
  })
  it("a webhook completion of a restricted cart that carries the account email is refused (completeCartWorkflow validate hook)", async () => {
    const w = world()
    await run(phoneCheckoutEmailGuard("cart"), w, phone, { params: { id: "cart_1" } }) // marks the cart restricted, clears the email
    w.carts.cart_1.email = OLD_EMAIL // copied back in later by Medusa
    await expect(assertCartEmailAllowed(w.container, "cart_1")).rejects.toThrow(/checkout_email_required/)
    w.carts.cart_1.email = "someone.else@example.com"
    await expect(assertCartEmailAllowed(w.container, "cart_1")).resolves.toBeUndefined()
    // A cart a phone session never touched is unaffected.
    w.carts.cart_2 = { id: "cart_2", email: OLD_EMAIL }
    await expect(assertCartEmailAllowed(w.container, "cart_2")).resolves.toBeUndefined()
  })
  it("cart transfer (guest cart with its own email, then SMS sign-in): the cart keeps the guest email, never the account's; completion passes", async () => {
    const w = world()
    w.carts.cart_1.email = "guest.typed@example.com"
    const transfer = (req: any) => { w.carts.cart_1.email = OLD_EMAIL; return { body: { cart: { ...w.carts.cart_1 } } } } // Medusa's transfer
    const r = await run(phoneCartTransfer(), w, phone, { params: { id: "cart_1" }, route: transfer })
    expect(w.carts.cart_1.email).toBe("guest.typed@example.com")
    expect(r.res.body.cart.email).toBe("guest.typed@example.com")
    await expect(assertCartEmailAllowed(w.container, "cart_1")).resolves.toBeUndefined()
    // Without a previous email the cart is left without one.
    const v = world()
    v.carts.cart_1.email = null
    await run(phoneCartTransfer(), v, phone, { params: { id: "cart_1" }, route: () => { v.carts.cart_1.email = OLD_EMAIL; return { body: { cart: { ...v.carts.cart_1 } } } } })
    expect(v.carts.cart_1.email).toBeNull()
  })
  it("a supplied email is recorded only after the update succeeded", async () => {
    const w = world()
    await run(markSessionEmail(), w, phone, { params: { id: "cart_1" }, body: { email: OLD_EMAIL }, route: () => ({ status: 400, body: { message: "invalid" } }) })
    const r = await run(phoneCheckoutEmailGuard("cart"), w, phone, { params: { id: "cart_1" } })
    expect(r.res.statusCode).toBe(400)
  })
  it("the cart redaction shows the shopper the email they typed (trimmed, any case)", async () => {
    const w = world()
    await run(markSessionEmail(), w, phone, { params: { id: "cart_1" }, body: { email: ` ${OLD_EMAIL.toUpperCase()} ` }, route: updateRoute(w) })
    let sent: any
    const res: any = { json: (b: any) => { sent = b } }
    const req: any = { scope: w.container, headers: phone, auth_context: { actor_type: "customer", actor_id: "cus_1", auth_identity_id: "ai_phone" } }
    await phoneSessionCartRedaction()(req, res, () => res.json({ cart: { id: "cart_1", email: OLD_EMAIL, customer: { id: "cus_1", email: OLD_EMAIL } } }))
    await new Promise((r) => setTimeout(r, 5))
    expect(sent.cart).toEqual({ id: "cart_1", email: OLD_EMAIL, customer: { id: "cus_1" } })
  })
})

describe("re-review follow-ups", () => {
  it("a restricted session paying a collection WITHOUT a cart (order balance, booking deposit) still pays without the account", async () => {
    const w = world()
    const { req, next } = await run(phoneCheckoutEmailGuard("payment_collection"), w, phone, { params: { id: "paycol_nocart" }, body: { provider_id: "pp_x", data: { return_url: "https://shop.example/r" } } })
    expect(next).toHaveBeenCalled()
    expect(req.auth_context.actor_id).toBeUndefined()
    expect(req.body.data).toEqual({ return_url: "https://shop.example/r" })
  })
  it("a restricted session's cart without an email cannot start a payment (400), so the provider never gets an empty address", async () => {
    const w = world()
    w.carts.cart_1.email = null
    const r = await run(phoneCheckoutEmailGuard("payment_collection"), w, phone, { params: { id: "paycol_1" }, body: { data: {} } })
    expect([r.res.statusCode, r.res.body.reason, r.next.mock.calls.length]).toEqual([400, "checkout_email_required", 0])
  })
  it("fails closed when the shared cache fails: no fallback to per-process memory", async () => {
    const w = world({ cacheDown: true })
    const r = await run(phoneCheckoutEmailGuard("cart"), w, phone, { params: { id: "cart_1" } })
    expect(r.next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/shared cache unavailable/) }))
    await expect(assertCartEmailAllowed(w.container, "cart_1")).rejects.toThrow(/shared cache unavailable/)
  })
})

describe("receipt email, every session", () => {
  const PLACEHOLDER = "phone.0123456789abcdef.abc123@customers.sedra.invalid"
  it("a cart with the placeholder or no email cannot pay or complete, also by webhook", async () => {
    for (const email of [PLACEHOLDER, ` ${PLACEHOLDER.toUpperCase()}`, "", null]) {
      const w = world()
      w.carts.cart_1.email = email
      for (const source of ["cart", "payment_collection"] as const) {
        const r = await run(phoneCheckoutEmailGuard(source), w, strong, { params: { id: source === "cart" ? "cart_1" : "paycol_1" }, aiId: "ai_code" })
        expect([r.res.statusCode, r.res.body.code, r.next.mock.calls.length]).toEqual([400, "checkout_email_required", 0])
      }
      await expect(assertCartEmailAllowed(w.container, "cart_1")).rejects.toThrow(/checkout_email_required/)
    }
  })
  it("the placeholder is refused on cart create and update; a real address is accepted", async () => {
    const w = world()
    const r = await run(markSessionEmail(), w, strong, { params: { id: "cart_1" }, body: { email: PLACEHOLDER }, aiId: "ai_code" })
    expect([r.res.statusCode, r.next.mock.calls.length]).toEqual([400, 0])
    expect((await run(markSessionEmail(), w, strong, { body: { email: "me@example.com" }, aiId: "ai_code" })).next).toHaveBeenCalled()
  })
  it("a payment collection without a cart is unaffected", async () => {
    const w = world()
    w.carts.cart_1.email = PLACEHOLDER
    expect((await run(phoneCheckoutEmailGuard("payment_collection"), w, strong, { params: { id: "paycol_nocart" }, aiId: "ai_code" })).next).toHaveBeenCalled()
  })
})

describe("receipt email after a payment was started, and on cart transfer", () => {
  const PLACEHOLDER = "phone.0123456789abcdef.abc123@customers.sedra.invalid"
  it("completion is not refused (no order would be left for held money); a new payment session still is", async () => {
    for (const status of ["authorized", "captured", "pending"]) {
      for (const email of [PLACEHOLDER, null]) {
        const w = world({ sessions: [status] })
        w.carts.cart_1.email = email
        await expect(assertCartEmailAllowed(w.container, "cart_1")).resolves.toBeUndefined()
        expect((await run(phoneCheckoutEmailGuard("cart"), w, strong, { params: { id: "cart_1" }, aiId: "ai_code" })).next).toHaveBeenCalled()
        expect((await run(phoneCheckoutEmailGuard("payment_collection"), w, strong, { params: { id: "paycol_1" }, aiId: "ai_code" })).res.statusCode).toBe(400)
      }
    }
    const failed = world({ sessions: ["error", "canceled"] })
    failed.carts.cart_1.email = PLACEHOLDER
    await expect(assertCartEmailAllowed(failed.container, "cart_1")).rejects.toThrow(/checkout_email_required/)
  })
  it("the older-email privacy rule still refuses a paid restricted cart", async () => {
    const w = world({ sessions: ["captured"] })
    await run(phoneCheckoutEmailGuard("cart"), w, phone, { params: { id: "cart_1" } })
    w.carts.cart_1.email = OLD_EMAIL
    await expect(assertCartEmailAllowed(w.container, "cart_1")).rejects.toThrow(/checkout_email_required/)
  })
  it("attaching a cart to a placeholder account keeps the cart's own email", async () => {
    const w = world()
    w.carts.cart_1.email = "guest.typed@example.com"
    const r = await run(phoneCartTransfer(), w, strong, { params: { id: "cart_1" }, aiId: "ai_code", route: () => { w.carts.cart_1.email = PLACEHOLDER; return { body: { cart: { ...w.carts.cart_1 } } } } })
    expect([w.carts.cart_1.email, r.res.body.cart.email]).toEqual(["guest.typed@example.com", "guest.typed@example.com"])
  })
  it("an existing cart's email cannot be cleared", async () => {
    const r = await run(markSessionEmail(), world(), strong, { params: { id: "cart_1" }, body: { email: null }, aiId: "ai_code" })
    expect([r.res.statusCode, r.next.mock.calls.length]).toEqual([400, 0])
  })
})
