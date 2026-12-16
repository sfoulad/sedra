/**
 * Provider-independent subscription vocabulary (commercial engine slice B). Nothing here knows Apple, Tap or any
 * other billing provider: providers translate their notifications into `SubscriptionEvent` and the lifecycle
 * (lifecycle.ts) only ever sees these types.
 */
export type ProviderId = "sandbox" | "apple" | "tap" | "manual"
export const PROVIDER_IDS: readonly ProviderId[] = ["sandbox", "apple", "tap", "manual"]

export type Cycle = "monthly" | "yearly"
export type AccountStatus = "trialing" | "active" | "past_due" | "suspended" | "cancelled" | "complimentary"

/** What a provider notification means for the subscription, whichever provider sent it. */
export type SubscriptionEventType = "purchased" | "renewed" | "payment_failed" | "recovered" | "cancelled" | "expired" | "refunded" | "plan_changed"
export const SUBSCRIPTION_EVENT_TYPES: readonly SubscriptionEventType[] = ["purchased", "renewed", "payment_failed", "recovered", "cancelled", "expired", "refunded", "plan_changed"]

/**
 * A normalized, verified provider event. `tenant_id` comes only from data the provider signed or hashed (Apple
 * appAccountToken, Tap metadata.tenant_id), never from a client request. Dates are ISO 8601 strings.
 */
export interface SubscriptionEvent {
  provider: ProviderId
  /** Unique per provider: the idempotency key (provider, provider_event_id). */
  provider_event_id: string
  tenant_id?: string
  provider_subscription_id: string
  type: SubscriptionEventType
  plan_code?: string
  cycle?: Cycle
  period_end?: string
  occurred_at: string
  /**
   * True when real money is or would be involved (Apple Production, Tap live mode, manual invoicing). Additive field:
   * while production charging is not enabled (charging-guard.ts) such an event is refused, never applied.
   */
  live?: boolean
}

/** The business's subscription as the lifecycle sees it (a plain copy of the billing account's subscription fields). */
export interface SubState {
  plan_code: string
  cycle: Cycle
  status: AccountStatus
  provider: ProviderId | null
  trial_ends_at: Date | null
  current_period_start: Date | null
  current_period_end: Date | null
  grace_ends_at: Date | null
  cancel_at_period_end: boolean
  scheduled_plan_code: string | null
  scheduled_cycle: Cycle | null
  /** plan code -> ISO time the trial started. One trial per business per plan code. */
  trials_used: Record<string, string>
}

/** What the lifecycle needs to know about a plan: facts, not the plan record. Prices are major units, null = no price. */
export interface PlanFacts {
  code: string
  /** Listed in the public catalogue. */
  public: boolean
  /** Offer says contact sales (Enterprise): never self-selected, no trial. */
  contact_sales: boolean
  available_for_new: boolean
  trial_days: number
  grace_days: number
  price: { monthly: number | null; yearly: number | null }
}
