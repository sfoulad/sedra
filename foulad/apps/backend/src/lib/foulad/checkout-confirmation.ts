import crypto from "crypto"
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, getVariantAvailability } from "@medusajs/framework/utils"
import { refreshCartItemsWorkflow } from "@medusajs/medusa/core-flows"
import { FouladError } from "./errors"
import { sendError } from "./http"
import { currencyDecimals } from "./money-precision"
import { customerAuthV2ForCart, customerAuthV2Mode } from "./customer-auth-v2"
import { cartOfPaymentCollection } from "./onboarding/commercial-gate"
import { TenantScope } from "./scope"
import { TENANT_MODULE } from "../../modules/tenant"
import { DEFAULT_NUMERALS, numeralsOfTenant, withNumerals, type Numerals } from "./numerals"
import { kvDel, kvGet, kvSet, withLock } from "./onboarding/kv"

/**
 * Final-confirmation revalidation (D15 criterion 8, owner approved 2026-12-02). Behind SEDRA_CUSTOMER_AUTH_V2; off: none of this runs.
 *
 * Before the final order confirmation Core recomputes, from authoritative data and never from a cache or a client, the cart's prices,
 * discounts, taxes, delivery fees and stock (`snapshotOfCart`). The shopper confirms a SNAPSHOT: Core issues a one-time confirmation
 * token bound to the cart, the customer and the snapshot's fingerprint. Payment-session creation and cart completion then require
 * that token, and re-check the fingerprint:
 * - nothing changed: the order is placed for exactly the confirmed total (the payment collection must equal the total too);
 * - anything changed (total, a price, a discount, tax, a delivery fee, stock, or the payment amount): 409 with the reason, an EN/AR
 *   explanation of what changed and a fresh confirmation; no order is created and nobody is charged. The shopper confirms again;
 * - the same rule holds for cash on delivery and every online method: the payment amount always equals the revalidated total
 *   (409 payment_amount_changed otherwise);
 * - idempotent: a cart that already has its order replays that order (no second order, no token needed); concurrent completions of one
 *   cart are serialized by a lock and the second one replays;
 * - concurrent price changes: the completion workflow's validate hook re-checks the fingerprint immediately before the order is created
 *   (assertStillConfirmed), so a change between the guard and the order forces reconfirmation as well.
 */
export const CONFIRMATION_HEADER = "x-sedra-checkout-confirmation"
export const CONFIRMATION_TTL_S = 900

const decimals = currencyDecimals
const money = (v: unknown, cur: string) => (Math.round(Number(v ?? 0) * 10 ** decimals(cur)) / 10 ** decimals(cur)).toFixed(decimals(cur))
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

export type Line = { id: string; variant_id: string | null; title: string; quantity: number; unit_price: string; total: string }
export type Snapshot = {
  currency_code: string
  total: string; subtotal: string; discount_total: string; tax_total: string; shipping_total: string
  lines: Line[]
  /** Delivery by the chosen option (not the method row id: re-adding the same option replaces the row and is no change). */
  shipping: { option_id: string; name: string; amount: string }[]
  promo_codes: string[]
  /** Lines the stock cannot cover now (the variant tracks inventory, no backorder). */
  unavailable: { line_id: string; variant_id: string; requested: number; available: number }[]
  /** The payment collection's amount, or null while there is none. */
  payment_amount: string | null
}

const CART_FIELDS = [
  "id", "currency_code", "customer_id", "sales_channel_id", "total", "subtotal", "discount_total", "tax_total", "shipping_total",
  "items.id", "items.title", "items.variant_id", "items.quantity", "items.unit_price", "items.total", "items.variant.manage_inventory", "items.variant.allow_backorder",
  "shipping_methods.id", "shipping_methods.shipping_option_id", "shipping_methods.name", "shipping_methods.amount", "promotions.code", "payment_collection.amount",
]

/** The authoritative snapshot of a cart (pure: the cart as read from Core and the availability per variant). */
export function snapshotOfCart(cart: any, availability: Record<string, { availability: number | null }> = {}): Snapshot {
  const cur = String(cart.currency_code ?? "").toLowerCase()
  const items: any[] = cart.items ?? []
  return {
    currency_code: cur,
    total: money(cart.total, cur), subtotal: money(cart.subtotal, cur), discount_total: money(cart.discount_total, cur), tax_total: money(cart.tax_total, cur), shipping_total: money(cart.shipping_total, cur),
    lines: items.map((i) => ({ id: i.id, variant_id: i.variant_id ?? null, title: String(i.title ?? ""), quantity: Number(i.quantity), unit_price: money(i.unit_price, cur), total: money(i.total, cur) })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    shipping: (cart.shipping_methods ?? []).map((m: any) => ({ option_id: String(m.shipping_option_id ?? m.id), name: String(m.name ?? ""), amount: money(m.amount, cur) })).sort((a: any, b: any) => (a.option_id < b.option_id ? -1 : a.option_id > b.option_id ? 1 : a.amount < b.amount ? -1 : 1)),
    promo_codes: (cart.promotions ?? []).map((p: any) => String(p.code)).sort(),
    unavailable: items.flatMap((i) => {
      const v = i.variant
      if (!i.variant_id || !v?.manage_inventory || v?.allow_backorder) return []
      const have = availability[i.variant_id]?.availability
      return typeof have === "number" && have < Number(i.quantity) ? [{ line_id: i.id, variant_id: i.variant_id, requested: Number(i.quantity), available: Math.max(0, have) }] : []
    }).sort((a, b) => (a.line_id < b.line_id ? -1 : 1)),
    payment_amount: cart.payment_collection?.amount == null ? null : money(cart.payment_collection.amount, cur),
  }
}

/** The fingerprint covers everything the shopper confirms (not the payment amount, which is compared with the total on its own). */
export const fingerprintOf = (s: Snapshot) => sha(JSON.stringify({ ...s, payment_amount: undefined }))

/**
 * Recomputes the cart from authoritative data and reads it, fresh each time. The stored cart (line unit prices, promotion adjustments, tax
 * lines, shipping amounts) is only as current as the last time it was touched, so it is refreshed first through Medusa's own path
 * (refreshCartItemsWorkflow with force_refresh: line prices from the current price lists and the cart's pricing context, promotions
 * re-evaluated, shipping method amounts, tax lines). A price raise, an ended promotion or a tax change after add-to-cart therefore
 * shows up here, in the guard and in the completion hook, before anything is fingerprinted. Stock is read live as well.
 */
export async function revalidateCart(c: any, cartId: string, parentStepIdempotencyKey?: string): Promise<Snapshot> {
  // Inside cart completion the completion workflow already holds the cart's lock; the refresh then runs as its sub-workflow (Medusa's
  // runAsStep convention: parentStepIdempotencyKey), so its own acquireLockStep is skipped instead of waiting on the held lock and
  // failing ("Failed to acquire lock for key cart_..."). Everywhere else it takes the lock as before.
  await refreshCartItemsWorkflow(c).run({ input: { cart_id: cartId, force_refresh: true }, ...(parentStepIdempotencyKey ? { context: { parentStepIdempotencyKey } } : {}) })
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({ entity: "cart", fields: CART_FIELDS, filters: { id: cartId } })
  const cart = (data as any[])[0]
  if (!cart) throw new FouladError("not_found", "Cart not found")
  const ids = [...new Set((cart.items ?? []).filter((i: any) => i.variant_id && i.variant?.manage_inventory && !i.variant?.allow_backorder).map((i: any) => i.variant_id))] as string[]
  let availability: Record<string, { availability: number | null }> = {}
  if (ids.length && cart.sales_channel_id) availability = await getVariantAvailability(query, { variant_ids: ids, sales_channel_id: cart.sales_channel_id }).catch(() => ({} as any))
  return snapshotOfCart(cart, availability)
}

/* ---------------------------------------------------------------- wording (EN and AR) */

const AR_CUR: Record<string, string> = { bhd: "د.ب.", sar: "ر.س", aed: "د.إ", kwd: "د.ك", qar: "ر.ق", omr: "ر.ع." }
/** Arabic money text: Western (ASCII) digits by default, Arabic-Indic only when the business's `numerals` is "arab"; always an ASCII "." decimal point. */
export const moneyEn = (amount: string, cur: string) => `${String(cur).toUpperCase()} ${amount}`
export const moneyAr = (amount: string, cur: string, numerals: Numerals = DEFAULT_NUMERALS) => `${withNumerals(amount, numerals)} ${AR_CUR[String(cur).toLowerCase()] ?? String(cur).toUpperCase()}`

export type Change = { kind: "price" | "discount" | "tax" | "delivery" | "stock" | "items"; before: string | null; after: string | null; message: { en: string; ar: string } }
const LABEL: Record<Change["kind"], { en: string; ar: string }> = {
  price: { en: "item prices", ar: "أسعار المنتجات" }, discount: { en: "discounts", ar: "الخصومات" }, tax: { en: "tax", ar: "الضريبة" },
  delivery: { en: "the delivery fee", ar: "رسوم التوصيل" }, stock: { en: "stock", ar: "المخزون" }, items: { en: "the items in your cart", ar: "المنتجات في سلتك" },
}

/** The business's digit system for a cart (its sales channel's business); Western when it cannot be resolved. */
export async function numeralsOfCart(c: any, cartId: string): Promise<Numerals> {
  try {
    const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "cart", fields: ["id", "sales_channel_id"], filters: { id: cartId } })
    const sc = (data as any[])[0]?.sales_channel_id
    const tenantId = sc ? await TenantScope.tenantOfSalesChannel(c, sc) : null
    return tenantId ? numeralsOfTenant(await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)) : DEFAULT_NUMERALS
  } catch {
    return DEFAULT_NUMERALS
  }
}

/** What differs between the snapshot the shopper confirmed and the one Core computes now. */
export function changesBetween(before: Snapshot, after: Snapshot, numerals: Numerals = DEFAULT_NUMERALS): Change[] {
  const cur = after.currency_code
  const out: Change[] = []
  const add = (kind: Change["kind"], b: string | null, a: string | null) => out.push({ kind, before: b, after: a, message: { en: `${LABEL[kind].en[0].toUpperCase()}${LABEL[kind].en.slice(1)} changed${b != null && a != null ? `: ${moneyEn(b, cur)} to ${moneyEn(a, cur)}` : ""}.`, ar: `تغيّرت ${LABEL[kind].ar}${b != null && a != null ? `: من ${moneyAr(b, cur, numerals)} إلى ${moneyAr(a, cur, numerals)}` : ""}.` } })
  const sig = (s: Snapshot) => JSON.stringify(s.lines.map((l) => [l.id, l.variant_id, l.quantity]))
  if (sig(before) !== sig(after)) add("items", null, null)
  else if (JSON.stringify(before.lines.map((l) => l.unit_price)) !== JSON.stringify(after.lines.map((l) => l.unit_price))) add("price", before.subtotal, after.subtotal)
  if (before.discount_total !== after.discount_total || before.promo_codes.join() !== after.promo_codes.join()) add("discount", before.discount_total, after.discount_total)
  if (before.tax_total !== after.tax_total) add("tax", before.tax_total, after.tax_total)
  if (before.shipping_total !== after.shipping_total || JSON.stringify(before.shipping) !== JSON.stringify(after.shipping)) add("delivery", before.shipping_total, after.shipping_total)
  if (JSON.stringify(before.unavailable) !== JSON.stringify(after.unavailable)) out.push({ kind: "stock", before: null, after: null, message: { en: "Some items are no longer available in the quantity you chose.", ar: "بعض المنتجات لم تعد متوفرة بالكمية التي اخترتها." } })
  return out
}

/** The text the shopper sees when the confirmed total no longer holds (nothing was charged, nothing was ordered). */
export function totalChangedMessage(before: Snapshot, after: Snapshot, changes: Change[], numerals: Numerals = DEFAULT_NUMERALS) {
  const cur = after.currency_code
  const what = changes.filter((c) => c.kind !== "stock")
  const en = before.total !== after.total
    ? `Your order total changed from ${moneyEn(before.total, cur)} to ${moneyEn(after.total, cur)}${what.length ? ` (${what.map((c) => LABEL[c.kind].en).join(", ")})` : ""}. Please review it and confirm again. You have not been charged.`
    : `Something in your order changed${what.length ? ` (${what.map((c) => LABEL[c.kind].en).join(", ")})` : ""}. Please review it and confirm again. You have not been charged.`
  const ar = before.total !== after.total
    ? `تغيّر إجمالي طلبك من ${moneyAr(before.total, cur, numerals)} إلى ${moneyAr(after.total, cur, numerals)}${what.length ? ` (${what.map((c) => LABEL[c.kind].ar).join("، ")})` : ""}. يُرجى مراجعته والتأكيد مرة أخرى. لم يتم خصم أي مبلغ منك.`
    : `تغيّر شيء في طلبك${what.length ? ` (${what.map((c) => LABEL[c.kind].ar).join("، ")})` : ""}. يُرجى مراجعته والتأكيد مرة أخرى. لم يتم خصم أي مبلغ منك.`
  return { en, ar }
}

/* ---------------------------------------------------------------- tokens */

type Stored = { cart_id: string; customer_id: string | null; fingerprint: string; snapshot: Snapshot }
const tokenKey = (token: string) => `checkout:confirm:${sha(token)}`
const confirmedKey = (cartId: string) => `checkout:confirmed:${cartId}`

/** Issues a confirmation for the cart as it stands now. The same fingerprint for the same customer gets the same token back (idempotent). */
export async function issueConfirmation(c: any, cartId: string, customerId: string | null) {
  const snapshot = await revalidateCart(c, cartId)
  const fingerprint = fingerprintOf(snapshot)
  const prev = (await kvGet(c, confirmedKey(cartId))) as { token: string; fingerprint: string; customer_id: string | null } | null
  let token = prev && prev.fingerprint === fingerprint && prev.customer_id === customerId ? prev.token : null
  if (!token) {
    token = `sdr_cc_${crypto.randomBytes(24).toString("base64url")}`
    await kvSet(c, tokenKey(token), { cart_id: cartId, customer_id: customerId, fingerprint, snapshot } satisfies Stored, CONFIRMATION_TTL_S)
    await kvSet(c, confirmedKey(cartId), { token, fingerprint, customer_id: customerId }, CONFIRMATION_TTL_S)
  }
  return { token, expires_in: CONFIRMATION_TTL_S, snapshot, fingerprint, can_confirm: snapshot.unavailable.length === 0 && (snapshot.payment_amount === null || snapshot.payment_amount === snapshot.total) }
}

const conflict = (reason: string, message: { en: string; ar: string }, details: Record<string, unknown> = {}) =>
  new FouladError("conflict", message.en, { reason, ...details }, message)

/**
 * Checks a confirmation token against the cart as it is NOW. Returns the confirmed snapshot on success; throws 409 (with a fresh
 * confirmation in `details.confirmation`) when the token is missing, expired or for another cart/customer (confirmation_required), or
 * when anything changed (total_changed, stock_changed, payment_amount_changed).
 */
export async function verifyConfirmation(c: any, cartId: string, customerId: string | null, token: string | null | undefined) {
  const fresh = async () => { const i = await issueConfirmation(c, cartId, customerId); return { confirmation: { token: i.token, expires_in: i.expires_in, total: i.snapshot.total, currency_code: i.snapshot.currency_code, snapshot: i.snapshot, can_confirm: i.can_confirm } } }
  const stored = token ? ((await kvGet(c, tokenKey(token))) as Stored | null) : null
  if (!stored || stored.cart_id !== cartId || stored.customer_id !== customerId) {
    throw conflict("confirmation_required", { en: "Please review your order and confirm it before paying.", ar: "يُرجى مراجعة طلبك وتأكيده قبل الدفع." }, await fresh())
  }
  const now = await revalidateCart(c, cartId)
  if (now.unavailable.length) {
    throw conflict("stock_changed", { en: "Some items are no longer available in the quantity you chose. Please update your cart. You have not been charged.", ar: "بعض المنتجات لم تعد متوفرة بالكمية التي اخترتها. يُرجى تحديث سلتك. لم يتم خصم أي مبلغ منك." }, { changes: changesBetween(stored.snapshot, now, await numeralsOfCart(c, cartId)), ...(await fresh()) })
  }
  if (fingerprintOf(now) !== stored.fingerprint) {
    const numerals = await numeralsOfCart(c, cartId)
    const changes = changesBetween(stored.snapshot, now, numerals)
    const message = totalChangedMessage(stored.snapshot, now, changes, numerals)
    throw conflict("total_changed", message, { previous_total: stored.snapshot.total, new_total: now.total, currency_code: now.currency_code, changes, ...(await fresh()) })
  }
  // The money taken must equal the total the shopper confirmed, for cash on delivery and every online method alike.
  if (now.payment_amount !== null && now.payment_amount !== now.total) {
    throw conflict("payment_amount_changed", { en: "The payment amount no longer matches your order total. Please confirm again. You have not been charged.", ar: "مبلغ الدفع لم يعد يطابق إجمالي طلبك. يُرجى التأكيد مرة أخرى. لم يتم خصم أي مبلغ منك." }, { payment_amount: now.payment_amount, total: now.total, ...(await fresh()) })
  }
  return stored.snapshot
}

/** Whether an order already exists for the cart (the order link decides, as in complete-cart-guards). */
export async function cartHasOrder(c: any, cartId: string) {
  const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
  return !!(data as any[])[0]?.order_id
}

/**
 * Inside the completion workflow, right before the order is created: when a confirmation exists for this cart (the shopper confirmed a
 * snapshot), the cart must still match it. A change between the HTTP guard and here (a price edit, a promotion ending, stock sold)
 * aborts the completion; the shopper reconfirms. Carts nobody confirmed (a webhook completing a gateway payment) only need the
 * payment amount to equal the total. Flag off: no-op. `parentStepIdempotencyKey`: the completion hook's step key (the cart lock is held).
 */
export async function assertStillConfirmed(c: any, cartId: string, parentStepIdempotencyKey?: string) {
  if (!(await customerAuthV2ForCart(c, cartId))) return
  const now = await revalidateCart(c, cartId, parentStepIdempotencyKey)
  const confirmed = (await kvGet(c, confirmedKey(cartId))) as { fingerprint: string } | null
  if (confirmed && confirmed.fingerprint !== fingerprintOf(now)) {
    const m = { en: "Your order changed while it was being confirmed. Please review it and confirm again. You have not been charged.", ar: "تغيّر طلبك أثناء التأكيد. يُرجى مراجعته والتأكيد مرة أخرى. لم يتم خصم أي مبلغ منك." }
    throw new Error(`${m.en} Reason: total_changed`)
  }
  if (now.payment_amount !== null && now.payment_amount !== now.total) throw new Error("The payment amount does not match the order total. Reason: payment_amount_changed")
}

/** Forgets the confirmation once the order exists. */
export const forgetConfirmation = (c: any, cartId: string) => kvDel(c, confirmedKey(cartId))

/* ---------------------------------------------------------------- HTTP guards */

const customerOf = (req: MedusaRequest) => { const a = (req as any).auth_context; return a?.actor_type === "customer" && a.actor_id ? String(a.actor_id) : null }
const tokenOf = (req: MedusaRequest) => { const h = req.headers[CONFIRMATION_HEADER]; return typeof h === "string" && h.length <= 200 ? h : Array.isArray(h) ? String(h[0]).slice(0, 200) : null }

/**
 * POST /store/carts/:id/complete (after the sign-in guards): the confirmed snapshot must still hold. Serialized per cart by a lock held
 * until the response is sent, so concurrent completions never race; a cart that already has its order replays it (no token needed).
 */
export async function checkoutRevalidationGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const cartId = req.params.id
  try {
    if (!(await customerAuthV2ForCart(req.scope, cartId))) return next()
    await withLock(req.scope, `checkout-complete:${cartId}`, async () => {
      if (await cartHasOrder(req.scope, cartId)) return next()
      await verifyConfirmation(req.scope, cartId, customerOf(req), tokenOf(req))
      // Hold the lock until this request has been answered (the order is created by the route after next()).
      await new Promise<void>((resolve) => { res.once("finish", () => resolve()); res.once("close", () => resolve()); next() })
    }, 30)
  } catch (e) {
    if (!res.headersSent) sendError(res, e)
  }
}

/** POST /store/payment-collections/:id/payment-sessions: the confirmed snapshot must hold before any session (so before any gateway takes money). */
export async function checkoutRevalidationSessionGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  if (customerAuthV2Mode() === "off") return next()
  try {
    const cartId = await cartOfPaymentCollection(req.scope, req.params.id)
    if (!cartId) return next() // a booking deposit: not a cart checkout
    if (!(await customerAuthV2ForCart(req.scope, cartId))) return next()
    await verifyConfirmation(req.scope, cartId, customerOf(req), tokenOf(req))
    next()
  } catch (e) {
    sendError(res, e)
  }
}
