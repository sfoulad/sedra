import { z } from "zod"
import type { Cycle, ProviderId, SubscriptionEvent } from "../types"
import { SUBSCRIPTION_EVENT_TYPES } from "../types"

/** Who issues the tax invoice: Apple is the merchant of record and issues its own receipts; otherwise Sedra does. */
export type Invoicing = "sedra" | "provider"

/** What the app must do next to complete a purchase. Normalized: the app never sees provider specifics beyond this. */
export type PurchaseInstruction =
  /** Sandbox: the change was applied at once (no money). The orchestrator applies `event`. */
  | { kind: "applied"; event: SubscriptionEvent }
  /** Apple: the app runs a StoreKit purchase of `product_id`, setting appAccountToken to `app_account_token`. */
  | { kind: "storekit"; product_id: string; app_account_token: string; environment: "sandbox" | "production" }
  /** Tap: the app opens `url` for the hosted checkout. */
  | { kind: "redirect"; url: string; invoice_id?: string; charge_id?: string }
  /** Manual: Sedra invoices the business and a platform administrator records the payment. */
  | { kind: "manual"; reference: string }

export interface PurchaseAccount { tenant_id: string }
export interface PurchasePlan { code: string }
export interface PurchaseOptions {
  /** "sandbox" never moves money (Apple Sandbox / TestFlight, Tap test mode). Default "production". */
  environment?: "sandbox" | "production"
  /** Sandbox only: the event type to synthesize. */
  direction?: "new" | "upgrade"
  now?: Date
  /** Sandbox only: a unique id for the synthesized event (default: random). */
  event_id?: string
  /** Tap: the open invoice to pay and where Tap sends the payer back and notifies. */
  /** Apple: product id -> plan and cycle, built from the commercial catalogue (provider-pricing.ts). */
  products?: Record<string, { plan_code: string; cycle: Cycle }>
  invoice?: {
    id: string; number: string; tenant_id: string; account_id: string; total: string; currency_code: string
    payer: "card" | "benefit"; return_url: string; webhook_url: string; customer: { first_name?: string; email?: string }
  }
}

/**
 * A billing provider. The lifecycle never knows which one is in use: providers translate purchases into
 * instructions and their notifications into `SubscriptionEvent`. No implementation in this slice calls out to Apple,
 * Tap or any network: verification goes through the injected `V` verifier, and the purchase methods only build
 * instructions.
 */
export interface BillingProvider<V = unknown> {
  readonly id: ProviderId
  readonly invoicing: Invoicing
  /** True only when this provider would take real money in the current configuration (charging-guard.ts). */
  chargingLive(): boolean
  /** Builds the purchase instruction. Refuses with `subscription_charging_not_enabled` when it would take real money. */
  startPurchase(account: PurchaseAccount, plan: PurchasePlan, cycle: Cycle, opts?: PurchaseOptions): PurchaseInstruction | Promise<PurchaseInstruction>
  /**
   * Verifies and normalizes one raw provider notification. Returns null for a notification that is genuine but means
   * nothing to the subscription (it is acknowledged and ignored). Throws on an invalid signature or hash, or on a
   * live event while charging is not enabled.
   */
  normalizeEvent(raw: unknown, verifier: V, ctx?: { products?: Record<string, { plan_code: string; cycle: Cycle }> }): Promise<SubscriptionEvent | null>
}

const iso = z.string().refine((s) => !Number.isNaN(Date.parse(s)), "ISO 8601 date-time")

/** The normalized event, validated: used for sandbox and manual events and by the orchestrator before applying anything. */
export const SubscriptionEventSchema = z.object({
  provider: z.enum(["sandbox", "apple", "tap", "manual"]),
  provider_event_id: z.string().min(1).max(200),
  tenant_id: z.string().min(1).max(64).optional(),
  provider_subscription_id: z.string().min(1).max(200),
  type: z.enum(SUBSCRIPTION_EVENT_TYPES as unknown as [string, ...string[]]),
  plan_code: z.string().min(1).max(60).optional(),
  cycle: z.enum(["monthly", "yearly"]).optional(),
  period_end: iso.optional(),
  occurred_at: iso,
  live: z.boolean().optional(),
}).strict()
