import { authenticate, authorize, defineMiddlewares } from "@medusajs/framework/http"
import { asMedusaError, assertNoOpenCapture, installPaymentCaptureGuard, withCaptureContext } from "../lib/foulad/payment-capture-guard"
import { SYSTEM_PAYMENT_PROVIDER_ID, shopperPaymentData } from "../lib/foulad/shopper-payment-data"
import "../types/rbac"
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { isPlatformAdmin } from "../lib/foulad/actor"
import { TenantScope } from "../lib/foulad/scope"
import { recordLegacyUse, successorPath } from "../lib/foulad/legacy"
import { setRootContainer } from "../lib/foulad/root-container"
import { assertCartCommercial, cartOfPaymentCollection, isSandboxTestCart, tenantsOfCart } from "../lib/foulad/onboarding/commercial-gate"
import { assertCartStoreOnline } from "../lib/foulad/website-availability"
import { assertPaymentProviderAllowed, assertSandboxProviderAllowed, isSandboxProvider, testBusinessMayUseProvider } from "../lib/foulad/sandbox-only"
import { sendError } from "../lib/foulad/http"
import { BOOKING_MODULE } from "../modules/booking"
import { deliveryAddressCheck } from "../lib/foulad/address/delivery"
import { assertQaBookingPaymentAllowed, assertQaCheckoutAllowed } from "../lib/foulad/qa-customer"
import { adminInviteEmailGuard } from "../lib/foulad/admin-invite-guard"
import { customerTokenRefresh } from "../lib/foulad/customer-token-refresh"
import { qaContextMiddleware } from "../lib/foulad/qa-context"
import { markSessionEmail, phoneCartTransfer, phoneCheckoutEmailGuard } from "../lib/foulad/phone-checkout-email"
import { phoneSessionCartRedaction, phoneSessionGuard, type PhoneGate } from "../lib/foulad/step-up"
import { refuseCustomerCookieSession, storeCustomerMetadataGuard, storeCustomerTokenGuard } from "../lib/foulad/store-customer-metadata-guard"
import { storeOrderMetadataRedaction } from "../lib/foulad/store-order-redaction"
import { assertCartCustomerNotBlocked, assertCustomerNotBlocked } from "../lib/foulad/customer-block"
import { checkoutSignInGuard, checkoutSignInSessionGuard } from "../lib/foulad/checkout-sign-in-guards"
import { checkoutRevalidationGuard, checkoutRevalidationSessionGuard } from "../lib/foulad/checkout-confirmation"
import { customerPasswordRoutesClosed } from "../lib/foulad/customer-auth-v2"
import { assertDeliveryOptionsUsable, deliveryOptionRefusalBody, isDeliveryOptionRefusal } from "../lib/foulad/delivery-option-guard"
import { assertCartOrderAllowance } from "../lib/foulad/usage-limits"
import { ORDER_MUTATION_LOCKS, orderMutationLock } from "../lib/foulad/order-mutation-lock"
import { storeReturnInLockGuard, storeReturnOwnerGuard, storeReturnRefuseReceiveNow, storeReturnRequestShape } from "../lib/foulad/store-return-guard"
import { adminUserDeleteGuard } from "../lib/foulad/admin-user-delete-guard"
import { amendmentRoutes, orderAmendmentLock } from "../lib/foulad/order-amendment-lock"
import { refuseWorkflowExecution, WORKFLOW_EXECUTION_MATCHER, WORKFLOW_EXECUTION_REFUSED_METHODS } from "../lib/foulad/workflow-execution-guard"

/**
 * Core Medusa Admin routes are NOT tenant-aware, so they are reserved for
 * platform administrators. Merchant staff and agents use the tenant-scoped
 * Foulad API (/admin/foulad/*, /foulad/agent/*). The small allow-list lets the
 * dashboard shell load for merchant users so they can reach Sedra pages.
 */
const SHELL_GETS = [/^\/admin\/users\/me$/, /^\/admin\/stores(\/|$)/, /^\/admin\/feature-flags/, /^\/admin\/notifications/, /^\/admin\/locales/, /^\/admin\/views/, /^\/admin\/settings/, /^\/admin\/plugins/]
const UNGUARDED = [/^\/admin\/foulad(\/|$)/, /^\/admin\/invites\/accept/]
const userAuth = authenticate("user", ["session", "bearer"])

async function platformAdminGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const path = req.originalUrl.split("?")[0]
  if (UNGUARDED.some((r) => r.test(path))) return next()
  userAuth(req, res, async (err?: any) => {
    if (err) return next(err)
    const ctx = (req as any).auth_context
    if (!ctx) return // authenticate already responded 401
    if (req.method === "GET" && SHELL_GETS.some((r) => r.test(path))) return next()
    try {
      if (ctx.actor_type === "user" && (await isPlatformAdmin(req.scope, ctx.actor_id))) return next()
      res.status(403).json({ type: "not_allowed", message: "Core Admin API is restricted to platform administrators. Use the Sedra app or API." })
    } catch (e) {
      next(e)
    }
  })
}

/**
 * CORS for the public Agent API so the developer portal's "Try it" can call it from the browser.
 * Only origins in DOCS_CORS (default https://developers.sedra.one) are allowed; no cookies are used
 * (bearer credentials only), so Allow-Credentials is never sent. Other /foulad/* surfaces stay closed.
 */
const DOCS_ORIGINS = (process.env.DOCS_CORS || "https://developers.sedra.one").split(",").map((s) => s.trim()).filter(Boolean)
function agentCors(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const origin = req.headers.origin
  if (origin && DOCS_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin)
    res.setHeader("Vary", "Origin")
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS")
    res.setHeader("Access-Control-Allow-Headers", "authorization, content-type")
    res.setHeader("Access-Control-Max-Age", "600")
  }
  if (req.method === "OPTIONS") return res.status(204).end()
  next()
}

/** Legacy /foulad/* paths: still served, but marked deprecated and counted until clients migrate. */
function legacyPath(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const path = req.originalUrl.split("?")[0]
  res.setHeader("Deprecation", "true")
  res.setHeader("Link", `<${successorPath(path)}>; rel="successor-version"`)
  try {
    recordLegacyUse(path, req.headers["user-agent"] as string | undefined, (req.scope as any).resolve(ContainerRegistrationKeys.LOGGER))
  } catch {}
  next()
}

/** A promotion code may only be applied to carts of the tenant that owns it. */
async function tenantPromotionGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const codes: string[] = (req.body as any)?.promo_codes ?? []
    if (!codes.length) return next()
    const query = (req.scope as any).resolve(ContainerRegistrationKeys.QUERY)
    const { data: [cart] } = await query.graph({ entity: "cart", fields: ["sales_channel_id"], filters: { id: req.params.id } })
    if (!cart) return next()
    const tenantId = await TenantScope.tenantOfSalesChannel(req.scope, cart.sales_channel_id)
    const promos = await (req.scope as any).resolve(Modules.PROMOTION).listPromotions({ code: codes })
    const allowed = tenantId ? await TenantScope.promotionIds(req.scope, tenantId) : []
    if (promos.some((p: any) => !allowed.includes(p.id))) {
      return res.status(400).json({ type: "invalid_data", message: "The promotion code is not valid for this store." })
    }
    next()
  } catch (e) {
    next(e)
  }
}

/** Shopper payment sessions: only the shopper inputs are kept, and the manual system provider is not offered. */
function shopperPaymentSessionGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const body: any = req.body ?? {}
  if (body.provider_id === SYSTEM_PAYMENT_PROVIDER_ID) return res.status(400).json({ type: "invalid_data", message: "This payment method is not available" })
  if (body.data !== undefined) body.data = shopperPaymentData(body.data)
  const validated: any = (req as any).validatedBody
  if (validated?.data !== undefined) validated.data = body.data
  next()
}

/** Commercial lock: unverified or expired businesses cannot complete checkout or start payments (every channel). */
async function commercialCartGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const cartId = req.params.id && req.path.includes("/carts/") ? req.params.id : await cartOfPaymentCollection(req.scope, req.params.id)
    if (!cartId) {
      // A booking deposit's collection has no cart: its business decides whether a sandbox session may start.
      const providerId = String((req.body as any)?.provider_id ?? "")
      if (req.path.includes("/payment-sessions") && isSandboxProvider(providerId)) {
        const [b] = await (req.scope as any).resolve(BOOKING_MODULE).listBookings({ payment_collection_id: req.params.id }, { take: 1 })
        if (b) await assertSandboxProviderAllowed(req.scope, [b.tenant_id], providerId)
      }
      return next()
    }
    // Website taken offline (website.unpublish): no new payments or orders in its online store, test carts included.
    await assertCartStoreOnline(req.scope, cartId, { allowPaid: req.path.endsWith("/complete") })
    if (req.path.endsWith("/complete") && (await isSandboxTestCart(req.scope, cartId))) return next()
    let tenants: string[] | undefined
    if (req.path.includes("/payment-sessions")) {
      const providerId = String((req.body as any)?.provider_id ?? "")
      if (isSandboxProvider(providerId)) {
        // A real business never takes a sandbox payment (its storefront would fulfil an unpaid order): every business
        // in the cart must be a test business. Strict lookup, so a failure fails closed. Test-business sandbox
        // sessions stay outside the commercial lock, as before.
        await assertSandboxProviderAllowed(req.scope, await tenantsOfCart(req.scope, cartId, { strict: true }), providerId)
        return next()
      }
      if (!testBusinessMayUseProvider(providerId)) {
        // S4: test businesses never start a live gateway session (sandbox and offline only). Strict: a failed
        // listings lookup fails closed instead of dropping a merchant; the result is reused for the commercial lock.
        tenants = await tenantsOfCart(req.scope, cartId, { strict: true })
        await assertPaymentProviderAllowed(req.scope, tenants, providerId)
      }
    }
    await assertCartCommercial(req.scope, cartId, "checkout", tenants)
    next()
  } catch (e) {
    sendError(res, e)
  }
}

/**
 * Customer block (docs/contracts/customer-relationship-controls.md): a customer blocked by a business in the cart gets no payment session and no
 * completion there, before any money moves. A cart that already became an order, or whose payment is authorized, is left alone (allowPaid).
 */
async function customerBlockCartGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const pc = req.path.includes("/payment-collections/")
    const cartId = pc ? await cartOfPaymentCollection(req.scope, req.params.id) : req.params.id
    if (cartId) {
      const { data } = await (req.scope as any).resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
      if (!(data as any[])[0]?.order_id) await assertCartCustomerNotBlocked(req.scope, cartId, await tenantsOfCart(req.scope, cartId), { allowPaid: !pc })
    } else if (pc) {
      // A booking deposit's collection has no cart: the booking's business and customer decide.
      const [b] = await (req.scope as any).resolve(BOOKING_MODULE).listBookings({ payment_collection_id: req.params.id }, { take: 1 })
      if (b) await assertCustomerNotBlocked(req.scope, b.tenant_id, { customerId: b.customer_id, email: b.guest?.email, phone: b.guest?.phone })
    }
    next()
  } catch (e) {
    sendError(res, e)
  }
}

/**
 * limits.monthly_orders at checkout (commercial engine): refused before a payment session exists; at completion only
 * carts without an online payment session are checked, so money is never taken for an order that is then refused.
 */
async function orderLimitGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const pc = req.path.includes("/payment-collections/")
    const cartId = pc ? await cartOfPaymentCollection(req.scope, req.params.id) : req.params.id
    if (cartId) await assertCartOrderAllowance(req.scope, cartId, { atCompletion: !pc })
    next()
  } catch (e) {
    sendError(res, e)
  }
}

/** QA shoppers (QA sign-in, or reserved test emails on production) check out and pay deposits only at test businesses. */
async function qaCustomerGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const pc = req.path.includes("/payment-collections/")
    const cartId = pc ? await cartOfPaymentCollection(req.scope, req.params.id) : req.params.id
    if (cartId) await assertQaCheckoutAllowed(req.scope, cartId)
    // A booking deposit's collection has no cart: its booking decides.
    else if (pc) await assertQaBookingPaymentAllowed(req.scope, req.params.id)
    next()
  } catch (e) {
    sendError(res, e)
  }
}

/** Structured delivery address at checkout (policy delivery_address_enforcement: off | warn | enforce). */
async function deliveryAddressGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    // Cart completion (/store/carts/:id/complete) and payment-session creation (/store/payment-collections/:id/
    // payment-sessions): checking before the session exists keeps hosted-redirect gateways from taking money for a
    // cart the completion hook would refuse. No-op unless the policy is "enforce".
    const cartId = req.path.includes("/payment-collections/") ? await cartOfPaymentCollection(req.scope, req.params.id) : req.params.id
    if (!cartId) return next()
    const r: any = await deliveryAddressCheck(req.scope, cartId)
    if (r.ok || r.enforcement !== "enforce") return next()
    return res.status(400).json({ ok: false, status: "error", type: "invalid_data", code: "delivery_address_incomplete", message: "Complete the delivery address (building, road, block and the map location).", error: { code: "invalid_input", details: { reason: r.reason } } })
  } catch (e) {
    sendError(res, e)
  }
}

/**
 * Delivery option still usable (exists, enabled, belongs to the cart's business or vendor, right pickup/delivery
 * kind, not a vending machine's option on a web cart): when one is added to a cart, when a payment session is opened
 * and when the cart completes (the completion hook checks again for webhook-driven completion). 409 with code
 * delivery_option_unavailable. Runs after the checkout sign-in guards, so a shopper who must sign in is asked to first. See lib/foulad/delivery-option-guard.ts.
 */
async function deliveryOptionGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const pc = req.path.includes("/payment-collections/")
    const cartId = pc ? await cartOfPaymentCollection(req.scope, req.params.id) : req.params.id
    if (!cartId) return next()
    const adding = req.path.endsWith("/shipping-methods")
    const optionId = adding ? String((req.body as any)?.option_id ?? "") : ""
    if (adding && !optionId) return next() // the route's own validation answers a missing option_id
    await assertDeliveryOptionsUsable(req.scope, cartId, adding ? [optionId] : undefined)
    next()
  } catch (e) {
    if (isDeliveryOptionRefusal(e)) return res.status(409).json(deliveryOptionRefusalBody(e))
    sendError(res, e)
  }
}

// Checkout authentication policy guards: lib/foulad/checkout-sign-in-guards.ts (ADR 0016).

/**
 * Phone sessions on store routes (owner rule 2026-11-30: SMS ownership alone never exposes a previous owner's data;
 * lib/foulad/step-up.ts). Every customer-authenticated store route that returns or changes account data is listed,
 * for the /store/sedra and /store/foulad paths and Medusa's stock routes; the route-table test
 * (phone-session-routes.unit.spec.ts) fails when a new customer route is not covered.
 */
const phoneCustomerAuth = authenticate("customer", ["session", "bearer"], { allowUnauthenticated: true })
const profileChange = (req: any): PhoneGate | null => (["first_name", "last_name", "email", "phone", "metadata"].some((k) => req.body?.[k] !== undefined) ? "phone_strong" : "history")
export const PHONE_GATED: [string, string[], PhoneGate | ((req: any) => PhoneGate | null)][] = [
  ...["/store/sedra", "/store/foulad"].flatMap((p) => [
    [`${p}/account`, ["GET"], "history"],
    [`${p}/account/data-export`, ["GET"], "phone_strong"],
    [`${p}/account/delete-request`, ["POST"], "phone_strong"],
    [`${p}/orders`, ["GET"], "history"],
    [`${p}/customers/link`, ["POST"], "history"],
    [`${p}/booking/bookings`, ["GET"], "history"],
    [`${p}/booking/bookings/:id`, ["GET"], { table: "foulad_booking", param: "id" }],
    [`${p}/booking/bookings/:id/cancel`, ["POST"], { table: "foulad_booking", param: "id" }],
    [`${p}/booking/bookings/:id/reschedule`, ["POST"], { table: "foulad_booking", param: "id" }],
    [`${p}/booking/bookings/:id/confirm`, ["POST"], { table: "foulad_booking", param: "id" }],
    [`${p}/booking/bookings/:id/payment`, ["POST"], { table: "foulad_booking", param: "id" }],
    // A saved address of the account: only one created during this session.
    [`${p}/carts/:id/delivery-address`, ["POST"], { table: "customer_address", body: "address_id" }],
  ] as [string, string[], PhoneGate][]),
  // Stock Medusa store routes. Their responses (also of writes) include the whole customer or order.
  ["/store/orders", ["GET"], "history"],
  ["/store/orders/:id", ["GET"], { table: "order", param: "id" }],
  ["/store/orders/:id/transfer/request", ["POST"], "phone_strong"],
  ["/store/orders/:id/transfer/accept", ["POST"], "phone_strong"],
  ["/store/orders/:id/transfer/decline", ["POST"], "phone_strong"],
  ["/store/orders/:id/transfer/cancel", ["POST"], "phone_strong"],
  // A return request on an order created before the phone session (the order is the caller's own: store-return-guard.ts runs first).
  ["/store/returns", ["POST"], { table: "order", body: "order_id" }],
  ["/store/customers/me", ["GET"], "history"],
  ["/store/customers/me", ["POST"], profileChange],
  ["/store/customers/me/addresses", ["GET", "POST"], "history"],
  ["/store/customers/me/addresses/:address_id", ["GET"], { table: "customer_address", param: "address_id" }],
  ["/store/customers/me/addresses/:address_id", ["POST", "DELETE"], "history"],
]

/** Stock cart routes: answered with the customer reduced to its id for a phone session on an older account. */
export const PHONE_REDACTED: [string, string[]][] = [
  ["/store/carts", ["POST"]],
  ["/store/carts/:id", ["GET", "POST"]],
  ["/store/carts/:id/customer", ["POST"]],
  ["/store/carts/:id/line-items", ["POST"]],
  ["/store/carts/:id/line-items/:line_id", ["POST", "DELETE"]],
  ["/store/carts/:id/promotions", ["POST", "DELETE"]],
  ["/store/carts/:id/shipping-methods", ["POST"]],
  ["/store/carts/:id/taxes", ["POST"]],
  ["/store/carts/:id/complete", ["POST"]],
]

/** The caller's Idempotency-Key for the admin capture route, namespaced so it never meets a Sedra key. */
const adminCaptureKey = (v: unknown) => (typeof v === "string" && v.trim() ? `admin:${v.trim().slice(0, 200)}` : null)

const refuseOpenCapture = (of: (req: any) => { paymentId: string } | { orderId: string }) => (req: any, _res: any, next: any) => {
  assertNoOpenCapture(req.scope, of(req)).then(() => next(), (e: any) => next(e?.details?.reason === "capture_unresolved" ? asMedusaError(e) : e))
}

export default defineMiddlewares({
  routes: [
    // Payment providers (inside the payment module) need the application container; see lib/foulad/root-container.
    { matcher: "*", middlewares: [(req: any, _res: any, next: any) => { setRootContainer(req.scope); installPaymentCaptureGuard(req.scope); next() }] },
    // D15 qa mode (SEDRA_CUSTOMER_AUTH_V2=qa): puts store requests of a flagged test business, and central requests with a valid QA link,
    // in the QA context (lib/foulad/qa-context.ts). A no-op in every other mode.
    { matcher: "*", middlewares: [qaContextMiddleware] },
    { matcher: "/admin*", middlewares: [platformAdminGuard] },
    { matcher: "/admin/users/:id", methods: ["DELETE"], middlewares: [adminUserDeleteGuard] },
    // Medusa's generic "run / resume any workflow" API would run cancel-order, refund-payment... without the order lock: refused (lib/foulad/workflow-execution-guard.ts).
    { matcher: WORKFLOW_EXECUTION_MATCHER, methods: WORKFLOW_EXECUTION_REFUSED_METHODS as any, middlewares: [refuseWorkflowExecution] },
    // A public route never marks items as received (lib/foulad/store-return-guard.ts): receive_now is refused before any lookup or write.
    // A plain request is then locked per order (ORDER_MUTATION_LOCKS entry `/store/returns`), but only AFTER the customer, the revoked-token and the
    // ownership checks below: an anonymous or foreign caller must not be able to hold an order's lock (see the `/store/returns` entry further down).
    { matcher: "/store/returns", methods: ["POST"], middlewares: [storeReturnRefuseReceiveNow] },
    // Medusa's own order mutation routes take the canonical per-order credit lock (lib/foulad/order-mutation-lock.ts, same helper, key and
    // order as the Sedra capabilities). After the administrator guard: authentication and the stock validators are untouched.
    // `/store/returns` is the exception: its lock is registered below, after the ownership check.
    ...ORDER_MUTATION_LOCKS.filter((r) => r.matcher !== "/store/returns").map((r) => ({ matcher: r.matcher, methods: r.methods, middlewares: [orderMutationLock(r.target)] })) as any[],
    // Storefront return requests (lib/foulad/store-return-guard.ts, owner decision 2026-12-23): receive_now is refused first by the entry above (#433: no lock, no read,
    // no write), then the caller must be a signed-in customer (a revoked token is refused) who owns the order, at this storefront's business. Receipt stays with the merchant (/admin/returns/:id/receive/confirm,
    // platform administrators only). Before the phone-session gate below, so that gate only ever sees the caller's own orders.
    { matcher: "/store/returns", methods: ["POST"], middlewares: [authenticate("customer", ["session", "bearer"]), storeCustomerTokenGuard, storeReturnOwnerGuard()] },
    // The rest of a plain return request, after the ownership check (lib/foulad/store-return-guard.ts): (1) the caller's fields are checked (no
    // price, no location, nothing outside Medusa's customer input: 400 return_field_not_allowed), (2) the order lock of EVERY plain request (the
    // #422 entry, kept; only the order's own signed-in customer can take it), (3) inside the lock: the shipping option must be a return option of
    // the order's business and every quantity must still be returnable (409), both before Medusa's handler writes anything.
    { matcher: "/store/returns", methods: ["POST"], middlewares: [storeReturnRequestShape, orderMutationLock(ORDER_MUTATION_LOCKS.find((r) => r.matcher === "/store/returns")!.target), storeReturnInLockGuard()] },
    // A part capture needs a deterministic identity (payment-capture-key.ts): on this route it is the caller's Idempotency-Key header.
    // Medusa's own capture paths run through the capture guard (the `*` middleware above wraps the payment module's capturePayment once per process; the locked webhook subscriber names its own entry point); this only names the
    // entry point on the intent row (lib/foulad/payment-capture-guard.ts).
    // Refunding, or cancelling (Medusa only logs a refund it cannot make there), is refused up front while a capture is open.
    { matcher: "/admin/orders/:id/cancel", methods: ["POST"], middlewares: [refuseOpenCapture((req: any) => ({ orderId: req.params.id }))] },
    { matcher: "/admin/payments/:id/refund", methods: ["POST"], middlewares: [refuseOpenCapture((req: any) => ({ paymentId: req.params.id }))] },
    { matcher: "/admin/payments/:id/capture", methods: ["POST"], middlewares: [(req: any, _res: any, next: any) => withCaptureContext({ entryPoint: "admin_route", idempotencyKey: adminCaptureKey(req.headers?.["idempotency-key"]) }, async () => next())] },
    // Further order amendment steps (order edit request and cancel, draft order edits, return/claim/exchange cancel, fulfilment, payment collection by body order id).
    ...amendmentRoutes().map((r) => ({ matcher: r.matcher, methods: r.methods, middlewares: [orderAmendmentLock(r.target)] })) as any[],
    // Customer token refresh keeps auth_time and a phone session's window (sf_since); other tokens use Medusa's route.
    { matcher: "/auth/token/refresh", methods: ["POST"], middlewares: [customerTokenRefresh] },
    // Customers never get cookie sessions (a copied or revoked token could otherwise be turned into one that sign-out cannot reach).
    { matcher: "/auth/session", methods: ["POST"], middlewares: [refuseCustomerCookieSession] },
    ...PHONE_GATED.map(([matcher, methods, gate]) => ({ matcher, methods, middlewares: [phoneCustomerAuth, phoneSessionGuard(gate)] })) as any[],
    ...PHONE_REDACTED.map(([matcher, methods]) => ({ matcher, methods, middlewares: [phoneCustomerAuth, phoneSessionCartRedaction()] })) as any[],
    // Shopper phone SMS controls (ADR 0018): platform administrators only (platformAdminGuard above and the route's
    // own check), plus RBAC policies when the RBAC module is installed.
    { matcher: "/admin/sedra/shopper-phone", methods: ["GET"], middlewares: [authorize({ resource: "sedra_shopper_phone", operation: "read" })] },
    { matcher: "/admin/sedra/shopper-phone/*", methods: ["POST"], middlewares: [authorize({ resource: "sedra_shopper_phone", operation: "update" })] },
    // An accepted admin invitation always gets the invitation's email (ADR 0017).
    { matcher: "/admin/invites/accept", methods: ["POST"], middlewares: [adminInviteEmailGuard] },
    // Store order responses never carry the merchant's internal note or other staff-only order metadata.
    { matcher: "/store/orders", methods: ["GET"], middlewares: [storeOrderMetadataRedaction()] },
    { matcher: "/store/orders/:id", methods: ["GET"], middlewares: [storeOrderMetadataRedaction()] },
    // Customer authentication v2 (ADR 0019, SEDRA_CUSTOMER_AUTH_V2=1): customer email and password sign-in, registration and
    // reset are closed at the API, not only hidden in the storefront. Only the "customer" actor type: staff keep
    // /auth/user/emailpass. No-ops while the flag is off.
    { matcher: "/auth/customer/emailpass", middlewares: [customerPasswordRoutesClosed] },
    { matcher: "/auth/customer/emailpass/*", middlewares: [customerPasswordRoutesClosed] },
    // Shoppers cannot write Sedra's server-owned customer metadata (sedra_* / foulad_*) through stock store routes.
    // v2: customer self-registration (the password flow's second step) is closed too.
    { matcher: "/store/customers", methods: ["POST"], middlewares: [customerPasswordRoutesClosed, storeCustomerMetadataGuard] },
    { matcher: "/store/customers/me", methods: ["POST"], middlewares: [storeCustomerMetadataGuard] },
    { matcher: "/store/customers/me/addresses", methods: ["POST"], middlewares: [storeCustomerMetadataGuard] },
    { matcher: "/store/customers/me/addresses/:address_id", methods: ["POST"], middlewares: [storeCustomerMetadataGuard] },
    // Central customer session guard: a customer bearer token that predates the customer's "sessions valid after" marker (sign-out, or a
    // support recovery) is refused 401 session_revoked on every store route (stock and Sedra's) and every customer account route, so a
    // copied token dies with the sign-out and a store on a custom domain learns it on its next call. Not per route.
    { matcher: "/store/*", middlewares: [storeCustomerTokenGuard] },
    { matcher: "/sedra/customer/*", middlewares: [storeCustomerTokenGuard] },
    { matcher: "/foulad/customer/*", middlewares: [storeCustomerTokenGuard] },
    // Profile photos are sent as base64 JSON (at most 2 MB decoded); everything else keeps the default limit.
    { matcher: "/sedra/app/me/avatar", methods: ["POST"], bodyParser: { sizeLimit: "3mb" } },
    { matcher: "/foulad/app/me/avatar", methods: ["POST"], bodyParser: { sizeLimit: "3mb" } },
    { matcher: "/sedra/app/businesses/:tenant/media", methods: ["POST"], bodyParser: { sizeLimit: "7mb" } },
    // Single-use image upload links: raw bytes are streamed by the route (15 MB limit enforced there).
    { matcher: "/sedra/media/upload/:token", methods: ["PUT", "POST"], bodyParser: false },
    // Sedra customer accounts: the token is optional at the edge; each route decides (sign-in routes are public).
    { matcher: "/sedra/customer/*", middlewares: [authenticate("customer", ["bearer"], { allowUnauthenticated: true })] },
    { matcher: "/foulad/customer/*", middlewares: [authenticate("customer", ["bearer"], { allowUnauthenticated: true })] },
    { matcher: "/foulad/media/upload/:token", methods: ["PUT", "POST"], bodyParser: false },
    // Capability calls may carry a payment receipt (base64, at most 2 MB).
    { matcher: "/sedra/app/invoke/:capability", methods: ["POST"], bodyParser: { sizeLimit: "4mb" } },
    { matcher: "/foulad/app/invoke/:capability", methods: ["POST"], bodyParser: { sizeLimit: "4mb" } },
    { matcher: "/foulad/app/businesses/:tenant/media", methods: ["POST"], bodyParser: { sizeLimit: "7mb" } },
    // Inventory CSV import: at most 512 KB of CSV text (or its base64) per preview.
    { matcher: "/sedra/app/businesses/:tenant/inventory/import", methods: ["POST"], bodyParser: { sizeLimit: "1mb" } },
    { matcher: "/foulad/app/businesses/:tenant/inventory/import", methods: ["POST"], bodyParser: { sizeLimit: "1mb" } },
    { matcher: "/foulad/*", middlewares: [legacyPath] },
    { matcher: "/store/foulad/*", middlewares: [legacyPath] },
    { matcher: "/foulad/agent*", middlewares: [agentCors] },
    { matcher: "/sedra/agent*", middlewares: [agentCors] },
    { matcher: "/store/foulad/orders", methods: ["GET"], middlewares: [authenticate("customer", ["session", "bearer"])] },
    { matcher: "/store/sedra/orders", methods: ["GET"], middlewares: [authenticate("customer", ["session", "bearer"])] },
    { matcher: "/store/foulad/customers/link", methods: ["POST"], middlewares: [authenticate("customer", ["session", "bearer"])] },
    // Central customer account (self-service) and cross-domain sign-in handoff.
    ...["/store/foulad", "/store/sedra"].flatMap((p) => [
      { matcher: `${p}/account`, methods: ["GET"], middlewares: [authenticate("customer", ["session", "bearer"])] },
      { matcher: `${p}/account/data-export`, methods: ["GET"], middlewares: [authenticate("customer", ["session", "bearer"])] },
      { matcher: `${p}/account/delete-request`, methods: ["POST"], middlewares: [authenticate("customer", ["session", "bearer"])] },
      { matcher: `${p}/auth/handoff`, methods: ["POST"], middlewares: [authenticate("customer", ["session", "bearer"])] },
    ] as any[]),
    { matcher: "/store/sedra/customers/link", methods: ["POST"], middlewares: [authenticate("customer", ["session", "bearer"])] },
    // Booking: signed-in customers book as themselves. Anonymous requests reach the route only for browsing (services, availability) and, with customer
    // authentication v2 off (rollback), token-based guest access; with v2 on the routes refuse holds, confirmation and payment without a customer.
    { matcher: "/store/foulad/booking*", middlewares: [authenticate("customer", ["session", "bearer"], { allowUnauthenticated: true })] },
    { matcher: "/store/sedra/booking*", middlewares: [authenticate("customer", ["session", "bearer"], { allowUnauthenticated: true })] },
    { matcher: "/store/carts/:id/promotions", methods: ["POST"], middlewares: [tenantPromotionGuard] },
    { matcher: "/store/carts/:id/complete", methods: ["POST"], middlewares: [authenticate("customer", ["session", "bearer"], { allowUnauthenticated: true }), qaCustomerGuard, commercialCartGuard, customerBlockCartGuard, orderLimitGuard, deliveryAddressGuard, checkoutSignInGuard, deliveryOptionGuard, phoneCheckoutEmailGuard("cart"), checkoutRevalidationGuard] },
    { matcher: "/store/payment-collections/:id/payment-sessions", methods: ["POST"], middlewares: [authenticate("customer", ["session", "bearer"], { allowUnauthenticated: true }), shopperPaymentSessionGuard, qaCustomerGuard, commercialCartGuard, customerBlockCartGuard, orderLimitGuard, deliveryAddressGuard, checkoutSignInSessionGuard, deliveryOptionGuard, phoneCheckoutEmailGuard("payment_collection"), checkoutRevalidationSessionGuard] },
    // A phone session's own email for a cart (the account's older email never reaches orders or payments).
    { matcher: "/store/carts", methods: ["POST"], middlewares: [phoneCustomerAuth, markSessionEmail()] },
    { matcher: "/store/carts/:id", methods: ["POST"], middlewares: [phoneCustomerAuth, markSessionEmail()] },
    { matcher: "/store/carts/:id/customer", methods: ["POST"], middlewares: [phoneCustomerAuth, phoneCartTransfer()] },
    { matcher: "/store/carts/:id/shipping-methods", methods: ["POST"], middlewares: [deliveryOptionGuard] },
    { matcher: "/store/foulad/carts/*", middlewares: [authenticate("customer", ["session", "bearer"], { allowUnauthenticated: true })] },
    { matcher: "/store/sedra/carts/*", middlewares: [authenticate("customer", ["session", "bearer"], { allowUnauthenticated: true })] },
  ],
})
