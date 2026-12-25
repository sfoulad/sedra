import crypto from "crypto"
import { AbstractPaymentProvider, MedusaError, Modules, PaymentActions, PaymentSessionStatus } from "@medusajs/framework/utils"
import type {
  AuthorizePaymentInput, AuthorizePaymentOutput, CancelPaymentInput, CancelPaymentOutput, CapturePaymentInput, CapturePaymentOutput,
  DeletePaymentInput, DeletePaymentOutput, GetPaymentStatusInput, GetPaymentStatusOutput, InitiatePaymentInput, InitiatePaymentOutput,
  ProviderWebhookPayload, RefundPaymentInput, RefundPaymentOutput, RetrievePaymentInput, RetrievePaymentOutput, UpdatePaymentInput,
  UpdatePaymentOutput, WebhookActionResult,
} from "@medusajs/framework/types"
import { gatewayOf, sanitizeDetail, stableRef, type GatewayStatus, type Mode } from "../../lib/foulad/gateways"
import { rootContainer } from "../../lib/foulad/root-container"
import { isSedraWebhookCall } from "../../lib/foulad/payment-webhook-lock"
import { checkoutBlockedFor, providerOf } from "../../lib/foulad/payment-providers"
import { FouladError } from "../../lib/foulad/errors"
import { assertNotRealSandbox, assertNotTestLive } from "../../lib/foulad/sandbox-only"
import { assertLiveAmountWithinCap, auditLiveSession, liveBusinessAllowed } from "../../lib/foulad/live-payments"
import { TENANT_MODULE } from "../../modules/tenant"
import { verifyExternalRefundKey } from "../../lib/foulad/external-refund-key"
import { EXTERNAL_REFUND_KEY_PREFIX, OFFLINE_METHOD_IDS, assertCheckoutMethod } from "../../lib/foulad/offline-payments"
import {
  PUBLIC_API, accountById, assertReturnUrl, credentialsOf, enabledAccount, lastReturn, liveAllowed, recordEvent, recordEventOnce, sessionEvents, sessionOf, tenantName, tenantOfSession,
} from "../../lib/foulad/gateway-runtime"

/**
 * Merchant payment gateways as Medusa payment providers: pp_{tap|credimax|benefit}[-sandbox]_sedra.
 * Each payment uses the credentials of the business that owns the cart or booking (derived on the server).
 * A payment completes only after server-side confirmation from the provider. Live collection additionally
 * requires a live account and SEDRA_LIVE_PAYMENTS_ENABLED=1 (not authorized yet).
 */
const toStatus = (s: GatewayStatus) =>
  s === "captured" || s === "refunded" || s === "partially_refunded" ? PaymentSessionStatus.CAPTURED
    : s === "authorized" ? PaymentSessionStatus.AUTHORIZED
    : s === "failed" ? PaymentSessionStatus.ERROR
    : s === "canceled" ? PaymentSessionStatus.CANCELED
    : PaymentSessionStatus.PENDING
/** Medusa passes BigNumber objects or raw values; providers need plain major-unit numbers. */
const num = (v: any): number => {
  if (v === null || v === undefined) return NaN
  if (typeof v === "number") return v
  if (typeof v === "string") return Number(v)
  if (typeof v.numeric === "number") return v.numeric
  if (v.value !== undefined) return Number(v.value)
  return Number(v.toString?.())
}
const fail = (msg: string) => new MedusaError(MedusaError.Types.NOT_ALLOWED, msg)
const PAID: string[] = ["captured", "partially_refunded", "refunded"]

function make(gatewayId: "tap" | "credimax" | "benefit", mode: Mode) {
  return class extends AbstractPaymentProvider<Record<string, unknown>> {
    static identifier = mode === "sandbox" ? `${gatewayId}-sandbox` : gatewayId
    private gw = gatewayOf(gatewayId)!

    private async ctxFor(data: any) {
      const c = rootContainer()
      const account = await accountById(c, data.account_id)
      if (account.mode !== mode || account.provider !== gatewayId) throw fail("Payment account does not match this provider")
      return { c, account, creds: credentialsOf(account) }
    }

    async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
      const c = rootContainer()
      const sessionId = (input.context as any)?.idempotency_key as string
      if (!sessionId) throw fail("Missing payment session")
      // R2: a provider, or one of its modes, that is closed at checkout never starts a payment (BENEFIT live until
      // approved). Independent of the platform-wide live switch below: both must allow a live payment.
      const blocked = checkoutBlockedFor(providerOf(gatewayId), mode)
      if (blocked) throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `This payment method is not available yet (${blocked})`)
      if (mode === "live" && !liveAllowed()) throw fail("Live payment collection is not enabled on Sedra")
      const tenantId = await tenantOfSession(c, sessionId)
      // S4 at the point of use: a test business never starts a live gateway payment (fails closed).
      await assertNotTestLive(c, tenantId, mode)
      // D18: live also needs the business on SEDRA_LIVE_PAYMENTS_BUSINESSES (checked again here, not only at account enable).
      if (mode === "live" && !liveBusinessAllowed(await c.resolve(TENANT_MODULE).retrieveTenant(tenantId))) {
        throw new FouladError("forbidden", "Live payment processing is not authorized for this business", { reason: "live_payments_not_authorized" })
      }
      // ...and a real business never starts a sandbox gateway payment (a test card would "pay" a real order).
      await assertNotRealSandbox(c, tenantId, mode)
      const account = await enabledAccount(c, tenantId, gatewayId, mode)
      const returnTo = await assertReturnUrl(c, tenantId, (input.data as any)?.return_url)
      const creds = credentialsOf(account)
      const amount = num(input.amount)
      if (!(amount > 0)) throw fail("Invalid payment amount")
      const currency = String(input.currency_code).toLowerCase()
      if (mode === "live") {
        // D18: per-transaction cap (fails closed when unset) and an audit row, both before the gateway is called.
        const cap = assertLiveAmountWithinCap(amount, currency)
        await auditLiveSession(c, tenantId, { gateway: gatewayId, amount, currency, cap, session_id: sessionId })
      }
      const customer: any = (input.context as any)?.customer ?? {}
      const r = await this.gw.createCheckout(creds, mode, {
        reference: sessionId, amount, currency,
        return_url: `${PUBLIC_API()}/sedra/payments/return/${sessionId}`,
        webhook_url: `${PUBLIC_API()}/hooks/payment/${(this.constructor as any).identifier}_sedra`,
        merchant_name: await tenantName(c, tenantId),
        customer: { first_name: customer.first_name, last_name: customer.last_name, email: customer.email ?? (input.data as any)?.email, phone: customer.phone },
        metadata: { sedra_account: account.id },
      })
      await recordEvent(c, account, "checkout_created", { session_id: sessionId, provider_ref: r.provider_ref, amount, currency })
      const redirect = gatewayId === "credimax" ? `${PUBLIC_API()}/sedra/payments/pay/${sessionId}` : r.redirect_url
      return {
        id: r.provider_ref,
        status: PaymentSessionStatus.PENDING,
        // Payment session data is visible to the shopper: only public references, never credentials (sanitized).
        data: sanitizeDetail({ gateway_status: null, gateway: gatewayId, mode, tenant_id: tenantId, account_id: account.id, reference: sessionId, provider_ref: r.provider_ref, redirect_url: redirect, return_url: returnTo, amount, currency_code: currency, ...(r.extra ?? {}) }),
      }
    }

    /** Server-side status of this session's payment. The provider is asked about the payment this session created. */
    private async status(data: any) {
      const { c, account, creds } = await this.ctxFor(data)
      const returned = await lastReturn(c, account.tenant_id, account.id, data.reference)
      const s = await this.gw.fetchStatus(creds, mode, data.provider_ref, { reference: data.reference, returned, extra: data })
      // Tap sends a charge id back. Sedra always looks up the charge it created, so a different id in the browser
      // return can neither complete nor fail the payment; it is recorded for review.
      const returnMismatch = gatewayId === "tap" && !!returned?.tap_id && returned.tap_id !== data.provider_ref
      if (returnMismatch || (s as any).detail?.indicator === "mismatch") {
        await recordEventOnce(c, account, "return_mismatch", { session_id: data.reference, provider_ref: data.provider_ref, gateway_status: s.status }, `return:${returned?.tap_id ?? returned?.resultIndicator ?? ""}`).catch(() => {})
      }
      // An adapter that already failed closed on a mismatch (e.g. the BENEFIT inquiry) is recorded for review too.
      if (s.status === "failed" && /MISMATCH$/.test(String(s.raw_status ?? ""))) {
        await recordEventOnce(c, account, "provider_mismatch", { session_id: data.reference, provider_ref: s.provider_ref, raw_status: s.raw_status, provider: { amount: s.amount ?? null, currency: s.currency ?? null } }, String(s.raw_status)).catch(() => {})
      }
      // The provider must confirm the exact amount and currency of this session.
      // Fail closed: a finite positive amount equal to the session amount (±0.0005) and the same currency.
      const amt = Number(s.amount)
      const same = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 && Math.abs(n - Number(data.amount)) <= 0.0005 }
      // R1: for a capture, what was actually taken must equal the session amount too (a PARTIALLY_CAPTURED order
      // reports the requested amount in `amount` and the smaller sum in `captured`).
      const amountOk = same(amt) && (!PAID.includes(s.status) || same(s.captured))
      if ((PAID.includes(s.status) || s.status === "authorized") && (!amountOk || !s.currency || s.currency !== data.currency_code)) {
        // Money may have moved at the wrong amount: never completes, and the business is told to review it.
        await recordEventOnce(c, account, "amount_mismatch", { session_id: data.reference, provider_ref: s.provider_ref, expected: { amount: Number(data.amount), currency: data.currency_code }, provider: { amount: s.amount ?? null, captured: s.captured ?? null, currency: s.currency ?? null, status: s.status, raw_status: s.raw_status ?? null } }, `${s.amount}:${s.captured}:${s.currency}:${s.status}`).catch(() => {})
        return { s: { ...s, status: "failed" as GatewayStatus, raw_status: "AMOUNT_MISMATCH" }, c, account }
      }
      // A confirmed capture is final: nothing later (another return, an error page, a provider hiccup) downgrades
      // it. Refunds still show (they come from the provider's own records).
      if (data.gateway_status && PAID.includes(data.gateway_status) && !PAID.includes(s.status)) {
        await recordEventOnce(c, account, "status_regression_ignored", { session_id: data.reference, provider_ref: data.provider_ref, confirmed: data.gateway_status, reported: s.status, raw_status: s.raw_status ?? null }, `${s.status}:${s.raw_status ?? ""}`).catch(() => {})
        return { s: { ...s, status: data.gateway_status as GatewayStatus }, c, account }
      }
      return { s, c, account }
    }

    async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
      const data: any = input.data ?? {}
      const { s, c, account } = await this.status(data)
      // Repeated checks with the same outcome are recorded once.
      await recordEventOnce(c, account, "payment_checked", { session_id: data.reference, provider_ref: s.provider_ref, status: s.status, raw_status: s.raw_status ?? null }, `${s.status}:${s.raw_status ?? ""}`)
      return { status: toStatus(s.status), data: { ...data, gateway_status: s.status, raw_status: s.raw_status ?? null, confirmed_at: new Date().toISOString(), detail: sanitizeDetail((s as any).detail ?? null) } }
    }

    async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
      // Hosted checkouts are purchases (captured at the provider); capture only confirms it.
      const data: any = input.data ?? {}
      const { s } = await this.status(data)
      if (!["captured", "partially_refunded", "refunded"].includes(s.status)) throw fail(`The provider reports this payment as ${s.status}`)
      return { data: { ...data, gateway_status: s.status, captured_at: new Date().toISOString() } }
    }

    async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
      const data: any = input.data ?? {}
      const amount0 = num(input.amount)
      // A refund the merchant already completed at the provider's own portal (payments.refund_record_external) is only
      // RECORDED here: the provider is never contacted and no credentials are read. The marker is an HMAC the server
      // signs for (tenant, provider, provider refund reference, payment). A key that carries the marker prefix but does
      // not verify is refused before anything else happens (no provider call, nothing recorded); keys without the
      // prefix are ordinary refunds.
      const externalKey = (input.context as any)?.idempotency_key
      if (typeof externalKey === "string" && externalKey.startsWith(EXTERNAL_REFUND_KEY_PREFIX)) {
        if (!verifyExternalRefundKey(externalKey, { tenantId: data.tenant_id, paymentRef: data.reference })) {
          throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "The external refund marker is not valid", "invalid_external_refund_marker")
        }
        if (!(amount0 > 0) || amount0 - Number(data.amount) > 0.0005) throw fail("Invalid refund amount")
        return { data: { ...data, refunds: [...(data.refunds ?? []), { ref: null, key: externalKey, amount: amount0, status: "recorded_externally", at: new Date().toISOString() }] } }
      }
      const { c, account, creds } = await this.ctxFor(data)
      const amount = num(input.amount)
      if (!(amount > 0) || amount - Number(data.amount) > 0.0005) throw fail("Invalid refund amount")
      // Medusa passes the refund's idempotency key; a retry of the same refund sends the same provider reference
      // (Tap reference.idempotent, CrediMax transaction id, BENEFIT udf1), so the provider never refunds twice.
      const key = (input.context as any)?.idempotency_key
      const refundRef = key ? stableRef("rf", `${data.reference}:${key}`) : `rf${crypto.randomBytes(12).toString("hex")}`
      const existing = (data.refunds ?? []).find((x: any) => x.key === refundRef && x.status !== "failed")
      if (existing) return { data }
      let r
      try {
        // B5: the refund target is only the server-side reference this session created (never browser-delivered data).
        r = await this.gw.refund(creds, mode, data.provider_ref, amount, data.currency_code, { reference: data.reference, refund_reference: refundRef })
      } catch (e: any) {
        await recordEvent(c, account, "refund_failed", { session_id: data.reference, provider_ref: data.provider_ref, refund_key: refundRef, amount, message: String(e?.message ?? "").slice(0, 200) }).catch(() => {})
        throw fail("The provider did not accept the refund")
      }
      await recordEvent(c, account, "refund_requested", { session_id: data.reference, provider_ref: data.provider_ref, refund_ref: r.refund_ref, refund_key: refundRef, amount, currency: data.currency_code, status: r.status, raw_status: r.raw_status ?? null })
      if (r.status === "failed") throw fail("The provider declined the refund")
      return { data: { ...data, refunds: [...(data.refunds ?? []), { ref: r.refund_ref, key: refundRef, amount, status: r.status, at: new Date().toISOString() }] } }
    }

    async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
      return { data: { ...(input.data ?? {}), canceled_at: new Date().toISOString() } }
    }
    async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
      return { data: input.data }
    }
    async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
      // Amount changes need a new checkout session at the provider.
      const data: any = input.data ?? {}
      if (data.amount !== undefined && Math.abs(num(input.amount) - Number(data.amount)) > 0.0005) throw fail("The amount changed: start the payment again")
      return { data }
    }
    async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
      const { s } = await this.status(input.data ?? {})
      return { status: toStatus(s.status), data: input.data }
    }
    async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
      return { data: input.data }
    }

    async getWebhookActionAndData(payload: ProviderWebhookPayload["payload"]): Promise<WebhookActionResult> {
      if (!this.gw.verifyWebhook) return { action: PaymentActions.NOT_SUPPORTED }
      // Only Sedra's locked webhook subscriber gets an action (payment-webhook-lock.ts); Medusa's stock subscriber gets nothing.
      if (!isSedraWebhookCall()) return { action: PaymentActions.NOT_SUPPORTED }
      try {
        const c = rootContainer()
        const body: any = payload.data ?? {}
        const sessionId = String(body?.reference?.transaction ?? body?.metadata?.sedra_reference ?? body?.order?.id ?? "")
        const session = sessionId ? await sessionOf(c, sessionId) : null
        if (!session?.data?.account_id) return { action: PaymentActions.NOT_SUPPORTED }
        const { creds, account } = await this.ctxFor(session.data)
        const headers = Object.fromEntries(Object.entries(payload.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
        const v = this.gw.verifyWebhook(creds, headers, body)
        if (!v || v.provider_ref !== (session.data as any).provider_ref) return { action: PaymentActions.NOT_SUPPORTED }
        // A notification is recorded once (same notification id, or same payment and status). R3: recording it does
        // not make it "handled": until Sedra holds a captured payment for this session, a redelivery is processed
        // again (Medusa may not have finished the first one). Once captured, redeliveries do nothing.
        const key = v.event_id ?? `${v.kind ?? "payment"}:${v.refund_ref ?? ""}:${v.status}`
        const note = { session_id: session.id, provider_ref: v.provider_ref, kind: v.kind ?? "payment", status: v.status, refund_ref: v.refund_ref ?? null }
        if (v.kind === "refund") {
          await recordEventOnce(c, account, "webhook_received", note, key)
          return { action: PaymentActions.NOT_SUPPORTED }
        }
        const capturedInSedra = async () => {
          const [p] = await c.resolve(Modules.PAYMENT).listPayments({ payment_session_id: session.id }, { take: 1, select: ["id", "captured_at"] })
          return !!p?.captured_at
        }
        if (await capturedInSedra()) {
          await recordEventOnce(c, account, "webhook_received", { ...note, ignored: "already_captured" }, key)
          return { action: PaymentActions.NOT_SUPPORTED }
        }
        // Webhooks only nudge Sedra; the status is re-read from the provider before anything is recorded.
        const { s } = await this.status(session.data)
        await recordEventOnce(c, account, "webhook_received", { ...note, confirmed_status: s.status }, key)
        const data = { session_id: session.id, amount: Number((session.data as any).amount) } as any
        if (s.status === "captured") return { action: PaymentActions.SUCCESSFUL, data }
        if (s.status === "authorized") return { action: PaymentActions.AUTHORIZED, data }
        if (s.status === "failed") return { action: PaymentActions.FAILED, data }
        return { action: PaymentActions.NOT_SUPPORTED }
      } catch {
        return { action: PaymentActions.NOT_SUPPORTED }
      }
    }
  }
}

export const TapSandboxProvider = make("tap", "sandbox")
export const TapProvider = make("tap", "live")
export const CredimaxSandboxProvider = make("credimax", "sandbox")
export const CredimaxProvider = make("credimax", "live")
export const BenefitSandboxProvider = make("benefit", "sandbox")
export const BenefitProvider = make("benefit", "live")

/**
 * pp_offline_sedra: cash on delivery, cash at pickup, bank transfer, card terminal and cash in store.
 * Authorizing only records the customer's choice: nothing is paid when the order is placed. Money is recorded
 * later by the business (payments.record), which captures this payment; refunds and reversals are records too.
 * The method must be enabled by the business that owns the cart (checked on the server).
 */
export class OfflinePaymentProvider extends AbstractPaymentProvider<Record<string, unknown>> {
  static identifier = "offline"

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const c = rootContainer()
    const sessionId = (input.context as any)?.idempotency_key as string
    if (!sessionId) throw fail("Missing payment session")
    const data: any = input.data ?? {}
    const method = String(data.method ?? "")
    if (!(OFFLINE_METHOD_IDS as string[]).includes(method)) throw fail("Unknown offline payment method")
    const tenantId = await tenantOfSession(c, sessionId)
    // Recorded payments (staff, any enabled-or-not method) skip the checkout rules; customers' choices are checked.
    // Only the session context says so: request handlers build the context, shoppers only ever supply `data`.
    const recorded = (input.context as any)?.sedra_recorded === true
    if (!recorded) {
      try { await assertCheckoutMethod(c, tenantId, method, sessionId) } catch (e: any) { throw fail(e?.message ?? "Payment method not available") }
    }
    return { id: `off_${sessionId}`, status: PaymentSessionStatus.PENDING, data: { offline: true, method, tenant_id: tenantId, recorded, amount: num(input.amount), currency_code: String(input.currency_code).toLowerCase() } }
  }
  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    // A promise to pay, not a payment: authorized, never captured here.
    return { status: PaymentSessionStatus.AUTHORIZED, data: { ...(input.data ?? {}), authorized_at: new Date().toISOString() } }
  }
  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    return { data: { ...(input.data ?? {}), last_recorded_at: new Date().toISOString() } }
  }
  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    return { data: { ...(input.data ?? {}), last_refund_recorded_at: new Date().toISOString() } }
  }
  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    return { data: { ...(input.data ?? {}), canceled_at: new Date().toISOString() } }
  }
  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    return { data: input.data }
  }
  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    return { data: { ...(input.data ?? {}), amount: num(input.amount) } }
  }
  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    return { status: PaymentSessionStatus.AUTHORIZED, data: input.data }
  }
  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    return { data: input.data }
  }
  async getWebhookActionAndData(): Promise<WebhookActionResult> {
    return { action: PaymentActions.NOT_SUPPORTED }
  }
}
