import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { phoneSessionCutoff } from "./step-up"
import { kvGet, kvSet } from "./onboarding/kv"
import { cartOfPaymentCollection } from "./onboarding/commercial-gate"

/**
 * A phone session on an account older than its sign-in (step-up.ts phoneSessionCutoff) must not send order or
 * payment mail to the account's pre-existing email (owner decision 2026-11-30): a recycled number would reach the
 * previous owner's address. Medusa copies the account email onto a cart when it is created by, or attached to, the
 * account, and passes the account (customer) to payment providers. So, for such a session:
 * - every cart it touches is marked RESTRICTED (server-side record: the account's email at that time), so the rule
 *   holds at every later completion, also a payment webhook's (`assertCartEmailAllowed`, run by the
 *   completeCartWorkflow validate hook);
 * - an email it sends for a cart (POST /store/carts, POST /store/carts/:id) is recorded as SUPPLIED in this session,
 *   after the update succeeded (`markSessionEmail`);
 * - attaching a cart to the account (POST /store/carts/:id/customer) keeps the email the cart had, or clears it,
 *   never the account's (`phoneCartTransfer`);
 * - before a payment session starts and before completion (`phoneCheckoutEmailGuard`), a cart carrying the account's
 *   email that this session did not supply is cleared and answered 400 checkout_email_required; a payment session
 *   is then created WITHOUT the account (no customer context, no account holder): the provider sees only the cart's
 *   email.
 * Those rules leave other sessions alone. The checkout sign-in policy (#73) is unchanged and runs before these guards.
 *
 * Every session (receipt email): an account without an email of its own carries a placeholder address, which Medusa
 * copies onto its cart. It is never accepted as an order's email: POST /store/carts and /store/carts/:id refuse it
 * (and refuse clearing a cart's email), a cart with it, or with no email, cannot start a payment session (400
 * checkout_email_required) or complete, and attaching a cart to such an account keeps the cart's own address.
 * Completion does not apply this once a payment was started (`paymentStarted`): money may already be held or taken,
 * and a refusal would leave it without an order. The older-email rule above still applies then.
 */
type C = any
const TTL_S = 14 * 24 * 3600
const SUPPLIED = (cartId: string) => `sedra:cart-session-email:${cartId}`
const RESTRICTED = (cartId: string) => `sedra:cart-phone-restricted:${cartId}`
/** Emails are compared trimmed and lowercased everywhere here. */
export const normEmail = (e: unknown) => String(e ?? "").trim().toLowerCase()
/** An address that reaches the shopper: present, and not the placeholder of an account without an email. */
export const isReceiptEmail = (e: unknown) => {
  const email = normEmail(e)
  return !!email && !email.endsWith("@customers.sedra.invalid")
}
/**
 * A payment session that did not fail or get canceled. Also "pending": an `authorized` webhook completes the cart
 * before Medusa marks its session authorized.
 */
async function paymentStarted(c: C, cartId: string): Promise<boolean> {
  const { data: [cart] } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "cart", fields: ["id", "payment_collection.payment_sessions.status"], filters: { id: cartId } })
  return (cart?.payment_collection?.payment_sessions ?? []).some((s: any) => !["error", "canceled"].includes(String(s.status)))
}
const emailRequired = (res: any) => res.status(400).json({ type: "invalid_data", code: "checkout_email_required", message: "Enter the email address for this order.", reason: "checkout_email_required" })

/** The email this phone session supplied for the cart, or null. */
export async function suppliedEmailOf(c: C, cartId: string): Promise<string | null> {
  const v = await kvGet(c, SUPPLIED(cartId), true)
  return typeof v === "string" && v ? v : null
}

/** The account (customer id) if this is a phone session on an account older than its sign-in, else null. */
export async function gatedPhoneSession(req: any): Promise<{ customerId: string; accountEmail: string } | null> {
  const ac = req.auth_context
  if (ac?.actor_type !== "customer" || !ac.actor_id) return null
  const v = await phoneSessionCutoff({ scope: req.scope, headers: req.headers, auth_context: ac, customerId: ac.actor_id })
  if (!v.phone || v.cutoff === null) return null
  const [cu] = await req.scope.resolve(Modules.CUSTOMER).listCustomers({ id: ac.actor_id }, { take: 1 })
  return { customerId: ac.actor_id, accountEmail: normEmail(cu?.email) }
}

// Strict: when the shared cache fails, these refuse (KvUnavailable) instead of falling back to per-process memory a
// payment webhook worker could not see.
const restrict = (c: C, cartId: string, accountEmail: string) => kvSet(c, RESTRICTED(cartId), { account_email: accountEmail }, TTL_S, true)
const ok = (res: any) => !res.statusCode || res.statusCode < 400

/** Runs `after(body)` once the route answered successfully, then sends the (possibly updated) answer. */
function afterSuccess(res: any, after: (body: any) => Promise<any>) {
  const json = res.json.bind(res)
  res.json = (body: any) => {
    const work = ok(res) ? after(body).catch(() => body) : Promise.resolve(body)
    work.then((b) => json(b ?? body))
    return res
  }
}

/** POST /store/carts and POST /store/carts/:id: marks the cart restricted; records a supplied email after success. */
export function markSessionEmail() {
  return async (req: any, res: any, next: any) => {
    try {
      const sent = req.body?.email
      if (typeof sent === "string" && sent.trim() ? !isReceiptEmail(sent) : sent === null && !!req.params?.id) return emailRequired(res)
      const s = await gatedPhoneSession(req)
      if (!s) return next()
      const email = typeof req.body?.email === "string" ? normEmail(req.body.email) : ""
      if (req.params?.id) await restrict(req.scope, req.params.id, s.accountEmail)
      afterSuccess(res, async (body) => {
        const id = body?.cart?.id ?? req.params?.id
        if (!id) return body
        await restrict(req.scope, id, s.accountEmail)
        if (email) await kvSet(req.scope, SUPPLIED(id), email, TTL_S, true)
        return body
      })
      next()
    } catch (e) {
      next(e)
    }
  }
}

/**
 * POST /store/carts/:id/customer (Medusa's transfer copies the account email onto the cart): the cart keeps its own
 * address when the account only has a placeholder; for a restricted session it keeps the email it had (it was entered
 * in this browser), or none, never the account's.
 */
export function phoneCartTransfer() {
  return async (req: any, res: any, next: any) => {
    try {
      const s = await gatedPhoneSession(req)
      const carts = req.scope.resolve(Modules.CART)
      const [before] = await carts.listCarts({ id: req.params.id }, { take: 1, select: ["id", "email"] })
      const previousRaw: string | null = before?.email ?? null
      const previous = normEmail(previousRaw)
      if (!s && !isReceiptEmail(previous)) return next()
      if (s) {
        await restrict(req.scope, req.params.id, s.accountEmail)
        if (previous && previous !== s.accountEmail) await kvSet(req.scope, SUPPLIED(req.params.id), previous, TTL_S, true)
      }
      afterSuccess(res, async (body) => {
        const [after] = await carts.listCarts({ id: req.params.id }, { take: 1, select: ["id", "email"] })
        const current = normEmail(after?.email)
        const restore = async (email: string | null) => {
          await carts.updateCarts(req.params.id, { email })
          return body?.cart ? { ...body, cart: { ...body.cart, email } } : body
        }
        if (s && current === s.accountEmail && (await suppliedEmailOf(req.scope, req.params.id)) !== s.accountEmail) {
          return restore(previous && previous !== s.accountEmail && isReceiptEmail(previous) ? previousRaw : null)
        }
        if (current !== previous && isReceiptEmail(previous) && !isReceiptEmail(current)) return restore(previousRaw)
        return body
      })
      next()
    } catch (e) {
      next(e)
    }
  }
}

/** Whether a restricted cart may complete or pay with its current email (false: the account's older email). */
export async function cartEmailAllowed(c: C, cartId: string, cartEmail: unknown): Promise<boolean> {
  const r = await kvGet(c, RESTRICTED(cartId), true)
  if (!r?.account_email) return true
  const email = normEmail(cartEmail)
  if (!email || email !== r.account_email) return true
  return (await suppliedEmailOf(c, cartId)) === email
}

/** For the completeCartWorkflow validate hook: every completion (also by a payment webhook). */
export async function assertCartEmailAllowed(c: C, cartId: string) {
  const [cart] = await c.resolve(Modules.CART).listCarts({ id: cartId }, { take: 1, select: ["id", "email"] })
  if (cart && (!(await cartEmailAllowed(c, cartId, cart.email)) || (!isReceiptEmail(cart.email) && !(await paymentStarted(c, cartId))))) {
    const { MedusaError } = require("@medusajs/framework/utils")
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "Enter the email address for this order. Reason: checkout_email_required")
  }
}

/**
 * Completion (POST /store/carts/:id/complete) and payment sessions (POST /store/payment-collections/:id/payment-sessions):
 * a cart without a receipt email is refused for every session (completion: unless a payment was started); a cart carrying the account's older email that this phone session did not supply is cleared and refused; a payment
 * session of such a session is created without the account, so the provider only sees the cart's email.
 */
export function phoneCheckoutEmailGuard(source: "cart" | "payment_collection") {
  return async (req: any, res: any, next: any) => {
    try {
      const cartId = source === "cart" ? req.params.id : await cartOfPaymentCollection(req.scope, req.params.id)
      const refuse = () => emailRequired(res)
      if (cartId) {
        const [cart] = await req.scope.resolve(Modules.CART).listCarts({ id: cartId }, { take: 1, select: ["id", "email"] })
        // A new payment always needs the address; completion does not once a payment was started.
        if (cart && !isReceiptEmail(cart.email) && !(source === "cart" && (await paymentStarted(req.scope, cartId)))) return refuse()
      }
      const s = await gatedPhoneSession(req)
      if (!s) return next()
      let email: string | null = null
      if (cartId) {
        await restrict(req.scope, cartId, s.accountEmail)
        const carts = req.scope.resolve(Modules.CART)
        const [cart] = await carts.listCarts({ id: cartId }, { take: 1, select: ["id", "email", "customer_id"] })
        if (cart?.email && !(await cartEmailAllowed(req.scope, cartId, cart.email))) {
          await carts.updateCarts(cartId, { email: null })
          return refuse()
        }
        email = cart?.email ?? null
      }
      if (source === "payment_collection") {
        // Medusa passes the requester (customer_id) to the provider, which would read the account's email, name and
        // phone and create an account holder for it. A restricted session always pays WITHOUT the account, also for a
        // collection without a cart (an order's outstanding balance, a booking deposit); with a cart, the provider
        // gets the cart's email.
        req.auth_context = { ...req.auth_context, actor_id: undefined }
        if (email) for (const k of ["body", "validatedBody"]) {
          if (req[k] && typeof req[k] === "object") req[k] = { ...req[k], data: { ...(req[k].data ?? {}), email } }
        }
      }
      next()
    } catch (e) {
      next(e)
    }
  }
}
