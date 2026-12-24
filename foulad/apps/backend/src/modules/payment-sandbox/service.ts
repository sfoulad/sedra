import crypto from "crypto"
import { isLocalDevelopment, isProductionRuntime } from "../../lib/foulad/runtime-env"
import { isSedraWebhookCall } from "../../lib/foulad/payment-webhook-lock"
import {
  AbstractPaymentProvider,
  BigNumber,
  MedusaError,
  PaymentActions,
  PaymentSessionStatus,
} from "@medusajs/framework/utils"
import type {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  CreateAccountHolderInput,
  CreateAccountHolderOutput,
  DeleteAccountHolderInput,
  DeleteAccountHolderOutput,
  RetrieveAccountHolderInput,
  RetrieveAccountHolderOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types"

type Options = { webhookSecret?: string }

/**
 * Foulad sandbox payment provider.
 *
 * A deterministic, network-free stand-in for Bahrain gateways (Tap,
 * BENEFIT/BenefitPay, MyFatoorah, APS) used for development and automated
 * tests. It never handles card data: the storefront only sends a scenario
 * name. Scenarios: "success" (default), "decline", "pending" (completed later
 * by a signed webhook). NOT a real payment integration.
 */
export default class FouladSandboxPaymentProvider extends AbstractPaymentProvider<Options> {
  static identifier = "foulad-sandbox"
  protected options_: Options

  constructor(container: Record<string, unknown>, options: Options) {
    super(container, options)
    this.options_ = options || {}
  }

  static validateOptions(options: Record<string, unknown>) {
    if (isProductionRuntime() && String(options?.webhookSecret ?? "").length < 32) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "foulad-sandbox: webhookSecret (SANDBOX_PAYMENT_WEBHOOK_SECRET, 32+ characters) is required in production"
      )
    }
  }

  private ref() {
    return `sbx_${crypto.randomBytes(12).toString("hex")}`
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const id = this.ref()
    return {
      id,
      status: PaymentSessionStatus.PENDING,
      data: {
        sandbox_ref: id,
        amount: input.amount as any,
        currency_code: input.currency_code,
        scenario: (input.data as any)?.scenario ?? "success",
        ...((input.data as any)?.capture === "manual" ? { capture: "manual" } : {}),
        refunded: 0,
        state: "initiated",
      },
    }
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const scenario = (input.data as any)?.scenario
    return {
      status: PaymentSessionStatus.PENDING,
      data: {
        ...(input.data || {}),
        amount: input.amount as any,
        currency_code: input.currency_code,
        ...(scenario ? { scenario } : {}),
      },
    }
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const data = (input.data || {}) as Record<string, any>
    const manual = data.capture === "manual"
    switch (data.scenario) {
      case "decline":
        return { status: PaymentSessionStatus.ERROR, data: { ...data, state: "declined", decline_code: "sandbox_declined" } }
      case "pending":
        if (data.state === "authorized_by_webhook") {
          return manual ? { status: PaymentSessionStatus.AUTHORIZED, data } : { status: PaymentSessionStatus.CAPTURED, data: { ...data, captured_at: new Date().toISOString() } }
        }
        return { status: PaymentSessionStatus.PENDING, data: { ...data, state: "awaiting_webhook" } }
      default:
        // Like the merchant gateways' hosted checkouts (Tap, CrediMax, BENEFIT), a successful sandbox card payment is a
        // purchase: captured at authorization, so the merchant sees it as paid. Flows that take the money later (a
        // vending machine captures after dispensing) ask for capture: "manual" and stay authorized.
        if (manual) return { status: PaymentSessionStatus.AUTHORIZED, data: { ...data, state: "authorized", authorized_at: new Date().toISOString() } }
        return { status: PaymentSessionStatus.CAPTURED, data: { ...data, state: "captured", authorized_at: new Date().toISOString(), captured_at: new Date().toISOString() } }
    }
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const data = (input.data || {}) as Record<string, any>
    if (data.state === "cancelled") {
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "Cannot capture a cancelled sandbox payment")
    }
    return { data: { ...data, state: "captured", captured_at: new Date().toISOString() } }
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const data = (input.data || {}) as Record<string, any>
    const amount = Number(new BigNumber(input.amount as any).numeric)
    const refunded = Number(data.refunded || 0) + amount
    if (data.amount !== undefined && refunded > Number(new BigNumber(data.amount).numeric) + 1e-9) {
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "Refund exceeds captured amount")
    }
    return { data: { ...data, refunded, state: "refunded", last_refund_at: new Date().toISOString() } }
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    return { data: { ...(input.data || {}), state: "cancelled" } }
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    return { data: input.data }
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const state = (input.data as any)?.state
    const map: Record<string, PaymentSessionStatus> = {
      authorized: PaymentSessionStatus.AUTHORIZED,
      authorized_by_webhook: PaymentSessionStatus.AUTHORIZED,
      captured: PaymentSessionStatus.CAPTURED,
      cancelled: PaymentSessionStatus.CANCELED,
      declined: PaymentSessionStatus.ERROR,
    }
    return { status: map[state] ?? PaymentSessionStatus.PENDING, data: input.data }
  }

  /** Saved-customer support (real PSPs keep a customer/token vault; the sandbox keeps a reference only). */
  async createAccountHolder(input: CreateAccountHolderInput): Promise<CreateAccountHolderOutput> {
    const customer = input.context?.customer
    return { id: `sbx_cus_${customer?.id ?? crypto.randomBytes(6).toString("hex")}`, data: { customer_id: customer?.id ?? null } }
  }

  async retrieveAccountHolder(input: RetrieveAccountHolderInput): Promise<RetrieveAccountHolderOutput> {
    return { id: input.id, data: (input as any).data ?? {} }
  }

  async deleteAccountHolder(input: DeleteAccountHolderInput): Promise<DeleteAccountHolderOutput> {
    return { data: (input as any).context?.account_holder?.data ?? {} }
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    return { data: input.data }
  }

  /** Verifies HMAC-SHA256(rawBody) from header `x-foulad-sandbox-signature`. */
  static verifySignature(secret: string, rawBody: string | Buffer, signature?: string) {
    if (!secret || !signature) return false
    const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex")
    const a = Buffer.from(expected)
    const b = Buffer.from(String(signature))
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  }

  async getWebhookActionAndData(payload: ProviderWebhookPayload["payload"]): Promise<WebhookActionResult> {
    // Only Sedra's locked webhook subscriber gets an action (payment-webhook-lock.ts); Medusa's stock subscriber gets nothing.
    if (!isSedraWebhookCall()) return { action: PaymentActions.NOT_SUPPORTED }
    const secret = this.options_.webhookSecret || (isLocalDevelopment() ? "dev-sandbox-webhook" : "")
    const sig = (payload.headers?.["x-foulad-sandbox-signature"] as string) || undefined
    if (!FouladSandboxPaymentProvider.verifySignature(secret, payload.rawData as any, sig)) {
      return { action: PaymentActions.FAILED, data: { session_id: "", amount: 0 } as any }
    }
    const body = payload.data as Record<string, any>
    const data = { session_id: body.session_id, amount: new BigNumber(body.amount ?? 0) }
    switch (body.type) {
      case "payment.authorized":
        return { action: PaymentActions.AUTHORIZED, data }
      case "payment.captured":
        return { action: PaymentActions.SUCCESSFUL, data }
      case "payment.failed":
        return { action: PaymentActions.FAILED, data }
      default:
        return { action: PaymentActions.NOT_SUPPORTED }
    }
  }
}
