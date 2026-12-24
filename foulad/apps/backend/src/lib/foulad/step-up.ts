import jwt from "jsonwebtoken"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { customerAuthV2 } from "./customer-auth-v2"
import { AMR_OF, assertCustomerTokenCurrent, customerEmailProven, identitiesOf, methodEmailProven, requireRecentCustomerSignIn } from "./customer-auth"

/**
 * Shopper step-up (owner requirement 2026-11-30: "SMS ownership alone must never expose a previous owner's sensitive
 * data. Require additional ownership verification for account recovery, sensitive history and account changes.").
 *
 * Every Sedra customer token carries `sedra_amr`, the method of the sign-in that minted it (next to `auth_time`):
 *   "email_code" | "google" | "apple" | "phone" | "emailpass"
 * The names and meanings are stable (phone OTP, #80, reuses them; ADR 0017). The claim is never trusted alone: the
 * gate checks it against the token's auth identity in the database. Stock Medusa tokens (refresh, email-and-password
 * login) carry neither claim and never pass the gate.
 *
 * A STRONG method is a proven non-phone method: an email code, Google or Apple with a proven email, or email and
 * password whose address is the account's own, proven address.
 */
export type Amr = "email_code" | "google" | "apple" | "phone" | "emailpass"
const PROVIDER_OF: Record<Amr, string> = { email_code: "sedra_email", google: "sedra_google", apple: "sedra_apple", phone: "sedra_phone", emailpass: "emailpass" }
type C = any

const claimsOf = (authorization?: string): any => jwt.decode(String(authorization ?? "").replace(/^Bearer\s+/i, "")) ?? {}

async function customerOf(c: C, customerId: string) {
  const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
  return cu ?? null
}

/** Whether a stored sign-in method is strong (see above). */
export async function strongMethod(c: C, row: any, customer: any) {
  if (row.provider === "sedra_email") return true
  if (row.provider === "sedra_google" || row.provider === "sedra_apple") return methodEmailProven(row)
  // D15 (ADR 0019, flag on): the phone is the primary method. A number just verified by SMS (every phone sign-in
  // re-records it, and a dormant number never enters an account) is a strong, recent proof when the sign-in is within
  // the 10 minute window that requireStrongRecentSignIn applies. Test numbers count too (QA; they only reach test businesses).
  if (row.provider === "sedra_phone") return customerAuthV2() && typeof row.user_metadata?.phone_e164 === "string" && !!row.user_metadata?.phone_verified_at
  if (row.provider === "emailpass") return String(row.entity_id).toLowerCase() === String(customer?.email ?? "").toLowerCase() && !!customer && (await customerEmailProven(c, customer))
  return false
}

/** The strong method kinds this account has (what a step-up can use). */
export async function strongMethodKinds(c: C, customerId: string) {
  const customer = await customerOf(c, customerId)
  const out = new Set<string>()
  for (const r of await identitiesOf(c, customerId)) if (await strongMethod(c, r, customer)) out.add(AMR_OF[r.provider])
  return [...out].sort()
}

const stepUpRequired = (methods: string[]) =>
  new FouladError("forbidden", "Confirm it's you with another sign-in method to continue", { reason: "step_up_required", methods }, customerAuthV2() ? {
    en: "For your security, sign in again with your mobile number, Apple or Google to continue.", ar: "لحمايتك، سجّل الدخول مرة أخرى برقم هاتفك المحمول أو Apple أو Google للمتابعة.",
  } : {
    en: methods.length ? "For your security, sign in again with your email, Google or Apple to continue." : "For your security, this needs a sign-in with your email, Google or Apple. Contact Sedra support.",
    ar: methods.length ? "لحمايتك، سجّل الدخول مرة أخرى بالبريد الإلكتروني أو Google أو Apple للمتابعة." : "لحمايتك، يتطلب ذلك تسجيل الدخول بالبريد الإلكتروني أو Google أو Apple. تواصل مع دعم سيدرا.",
  })

/** The sign-in method of this session, verified against the token's auth identity (null when unknown). */
async function sessionMethod(c: C, customerId: string, authorization?: string) {
  const claims = claimsOf(authorization)
  const amr = claims.sedra_amr as Amr | undefined
  const rows = (await identitiesOf(c, customerId)).filter((r) => r.auth_identity_id === claims.auth_identity_id)
  const row = amr && PROVIDER_OF[amr] ? rows.find((r) => r.provider === PROVIDER_OF[amr]) : null
  return { amr: row ? amr! : null, row: row ?? null, rows }
}

/**
 * The gate for account changes, links and recovery: signed in within the last 10 minutes (403 recent_auth_required)
 * with a STRONG method (403 step_up_required, `methods` lists the strong methods this account can use).
 */
export async function requireStrongRecentSignIn(c: C, customerId: string, authorization?: string) {
  requireRecentCustomerSignIn(authorization)
  const s = await sessionMethod(c, customerId, authorization)
  if (!s.row || !(await strongMethod(c, s.row, await customerOf(c, customerId)))) throw stepUpRequired(await strongMethodKinds(c, customerId))
}

/* ---------------------------------------------------------------- phone sessions: the visibility window */

/**
 * A PHONE session (the token's auth identity is a phone sign-in method, or its `sedra_amr` says phone) sees only what
 * was created since its own sign-in: `sf_since` in the token (set to the phone sign-in's `auth_time`, kept on refresh
 * and on the store handoff). Older data (a previous owner's, since carriers reassign numbers) needs a strong step-up.
 * Returns the cutoff in seconds, or null when the session sees everything: not a phone session, or an account created
 * at or after the cutoff (all of it is this person's). Reusable by phone OTP (#80).
 */
export type PhoneCtx = { scope: C; headers: Record<string, any>; auth_context?: any; customerId: string }
const SKEW_S = 60
export async function phoneSessionCutoff(ctx: PhoneCtx): Promise<{ phone: boolean; cutoff: number | null }> {
  const claims = claimsOf(ctx.headers?.authorization)
  const aiId = ctx.auth_context?.auth_identity_id ?? claims.auth_identity_id
  const rows = aiId ? (await identitiesOf(ctx.scope, ctx.customerId)).filter((r) => r.auth_identity_id === aiId) : []
  const phone = rows.some((r) => r.provider === "sedra_phone") || claims.sedra_amr === "phone"
  if (!phone) return { phone: false, cutoff: null }
  // D15 (flag on): a number that signs in to an existing account is not dormant (phoneSignIn refuses a dormant number
  // and offers a new account), so the number holder sees the account's own history. Step-up stays for sensitive
  // actions (delete, export, link: requireStrongRecentSignIn) and a dormant number never reaches a session.
  if (customerAuthV2()) return { phone: true, cutoff: null }
  const num = (v: any) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null)
  // Without a readable sign-in time (a cookie session, an older token) only data from now on is visible.
  const cutoff = num(claims.sf_since) ?? num(claims.auth_time) ?? Math.floor(Date.now() / 1000)
  const cu = await customerOf(ctx.scope, ctx.customerId)
  const created = cu?.created_at ? Math.floor(new Date(cu.created_at).getTime() / 1000) : 0
  return { phone: true, cutoff: created >= cutoff - SKEW_S ? null : cutoff }
}

export type PhoneGate =
  | "strong" // a strong, recent sign-in, whatever the session (links)
  | "phone_strong" // a PHONE session must make a strong, recent sign-in; other sessions pass (account changes, deletion, export)
  | "history" // a phone session is refused while older data exists in the account (the whole list is older-scoped)
  | "never" // a phone session is always refused (for example sending a link code)
  | { table: "order" | "customer_address" | "foulad_booking" | "foulad_helpdesk_conversation"; param?: string; body?: string } // one item (from a route param or a body field): visible when created after the cutoff

/** Applies a gate for a customer session (403 step_up_required, `methods` = the strong methods available). */
export async function requirePhoneGate(ctx: PhoneCtx, gate: PhoneGate) {
  if (gate === "strong") return requireStrongRecentSignIn(ctx.scope, ctx.customerId, ctx.headers?.authorization)
  // D15 data rights (owner 2026-12-02, flag on): export, deletion, correction and the other account changes need a strong
  // sign-in within the last 10 minutes (the token's auth_time) for EVERY session type, not only for phone sessions.
  if (gate === "phone_strong" && customerAuthV2()) return requireStrongRecentSignIn(ctx.scope, ctx.customerId, ctx.headers?.authorization)
  const v = await phoneSessionCutoff(ctx)
  if (!v.phone) return
  if (gate === "phone_strong") return requireStrongRecentSignIn(ctx.scope, ctx.customerId, ctx.headers?.authorization)
  if (gate === "never") throw stepUpRequired(await strongMethodKinds(ctx.scope, ctx.customerId))
  if (v.cutoff === null) return
  if (gate === "history") throw stepUpRequired(await strongMethodKinds(ctx.scope, ctx.customerId))
  const id = String((gate.param ? (ctx as any).params?.[gate.param] : (ctx as any).body?.[gate.body!]) ?? "")
  if (!id && gate.body) return // no item referenced in the body: nothing older is touched
  const created = await createdAtOf(ctx.scope, gate.table, id)
  if (created === null || created < v.cutoff - SKEW_S) throw stepUpRequired(await strongMethodKinds(ctx.scope, ctx.customerId))
}

async function createdAtOf(c: C, table: string, id: string): Promise<number | null> {
  if (!id) return null
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`/* sedra_item_created */ select created_at from "${table}" where id = ? limit 1`, [id])
  const t = (rows as any[])[0]?.created_at
  return t ? Math.floor(new Date(t).getTime() / 1000) : null
}

/**
 * Store routes (stock and /store/sedra|foulad): the same gate as a middleware, keyed on the customer session
 * (`req.auth_context` from Medusa's authenticate, bearer or cookie). Non-customer requests pass untouched.
 */
export function phoneSessionGuard(gate: PhoneGate | ((req: any) => PhoneGate | null)) {
  return async (req: any, res: any, next: any) => {
    const ac = req.auth_context
    if (ac?.actor_type !== "customer" || !ac.actor_id) return next()
    try {
      const g = typeof gate === "function" ? gate(req) : gate
      if (g) await requirePhoneGate({ scope: req.scope, headers: req.headers, auth_context: ac, customerId: ac.actor_id, params: req.params, body: req.body } as any, g)
      next()
    } catch (e) {
      const { sendError } = require("./http")
      sendError(res, e)
    }
  }
}

/** Kept for compatibility: the history gate of a phone session. */
export async function requireStepUpForPriorHistory(c: C, customerId: string, authorization?: string) {
  return requirePhoneGate({ scope: c, headers: { authorization }, customerId }, "history")
}

/**
 * Stock cart responses include `customer` (id, email) and the cart's `email`, copied from the account when a cart is
 * attached to it. For a phone session on an account older than its sign-in, the customer is reduced to its id and an
 * email equal to the account's is removed from the response (the cart itself is unchanged). Other sessions untouched.
 */
export function phoneSessionCartRedaction() {
  return async (req: any, res: any, next: any) => {
    const ac = req.auth_context
    if (ac?.actor_type !== "customer" || !ac.actor_id) return next()
    try {
      const v = await phoneSessionCutoff({ scope: req.scope, headers: req.headers, auth_context: ac, customerId: ac.actor_id })
      if (!v.phone || v.cutoff === null) return next()
      // Loaded lazily: phone-checkout-email.ts imports this module.
      const { normEmail, suppliedEmailOf } = require("./phone-checkout-email")
      const cu = await customerOf(req.scope, ac.actor_id)
      const accountEmail = normEmail(cu?.email)
      const json = res.json.bind(res)
      res.json = (body: any) => {
        const redact = async (cart: any) => {
          if (!cart || typeof cart !== "object") return cart
          const out = { ...cart }
          if (out.customer) out.customer = { id: out.customer.id }
          // The account's email is hidden, unless this session typed it in for this cart.
          if (out.email && normEmail(out.email) === accountEmail && (!out.id || (await suppliedEmailOf(req.scope, out.id)) !== accountEmail)) out.email = null
          return out
        }
        ;(async () => {
          if (body?.cart) body = { ...body, cart: await redact(body.cart) }
          if (body?.order) body = { ...body, order: await redact(body.order) }
        })().catch(() => undefined).then(() => json(body))
        return res
      }
      next()
    } catch (e) {
      const { sendError } = require("./http")
      sendError(res, e)
    }
  }
}

/**
 * Whether this customer session meets the gate the shopper's OWN deletion route enforces (`POST /sedra/customer/account/delete`,
 * gate "phone_strong"): the same function, never a weaker rule. Used when a shopper account is linked to a merchant account, so the
 * link records whether the shopper proved ownership with a strong, recent sign-in (see linkCustomerAccount).
 */
export async function meetsShopperDeleteGate(c: C, customerId: string, authorization?: string): Promise<boolean> {
  try { await assertCustomerTokenCurrent(c, customerId, authorization); await requirePhoneGate({ scope: c, headers: { authorization }, customerId } as PhoneCtx, "phone_strong"); return true } catch { return false }
}
