import { FouladError } from "../../errors"
import { assertChargingAllowed, isChargingLive } from "../charging-guard"
import { assertTapUsable, createHostedCharge } from "../tap-billing"
import type { SubscriptionEvent, SubscriptionEventType } from "../types"
import type { BillingProvider } from "./types"

/**
 * Tap Payments as the PRIMARY billing provider for Sedra's own subscription (platform billing, never customer money).
 * Sedra issues the tax invoice (`invoicing` "sedra"). `startPurchase` creates the hosted, customer-initiated charge for
 * an invoice the orchestrator prepared (tap-billing.ts, through the injectable transport: tests use a fake and nothing
 * ever contacts Tap from this slice's tests). Live mode is refused by the charging guard. `normalizeEvent` maps a webhook
 * body for the provider-independent pipeline; the production webhook route does not trust the body and re-reads the charge
 * (tap-flow.ts handleTapWebhook). Verification here goes through the injected `TapVerifier`.
 *
 * The webhook shapes follow Tap's public documentation (charge and subscription objects). They must be reconciled with
 * real sandbox payloads before charging is enabled; the mapping is isolated in `mapTapEvent` for that reason.
 */
export interface TapVerifier {
  /** True when the body's hashstring matches. The verifier owns the secret key and the field order. */
  verify(body: unknown, hashstring: string | undefined): boolean | Promise<boolean>
}

export interface TapWebhook {
  id: string
  object: "charge" | "subscription" | "refund" | string
  live_mode?: boolean
  status?: string
  /** Milliseconds since the epoch. */
  created?: number
  /** Present on a charge made for a subscription. */
  subscription?: { id?: string } | null
  subscription_id?: string
  term?: { due?: number }
  /** Sedra sets tenant_id, plan_code, cycle and initial ("true" on the first charge) when it creates the checkout. */
  metadata?: Record<string, unknown> | null
}

const FAILED = new Set(["FAILED", "DECLINED", "TIMEDOUT", "RESTRICTED", "ABANDONED", "UNKNOWN"])
const meta = (b: TapWebhook, k: string) => (typeof b.metadata?.[k] === "string" ? (b.metadata![k] as string) : undefined)

/** Tap object + status -> the normalized event type; null = irrelevant (acknowledged and ignored). */
export function mapTapEvent(b: TapWebhook): SubscriptionEventType | null {
  const status = String(b.status ?? "").toUpperCase()
  if (b.object === "charge") {
    if (status === "CAPTURED") return meta(b, "initial") === "true" ? "purchased" : "renewed"
    if (FAILED.has(status)) return "payment_failed"
    return null
  }
  if (b.object === "refund") return status === "SUCCEEDED" || status === "REFUNDED" ? "refunded" : null
  if (b.object === "subscription") {
    if (status === "CANCELLED" || status === "CANCELED") return "cancelled"
    if (status === "EXPIRED" || status === "COMPLETED") return "expired"
    return null
  }
  return null
}

const iso = (ms: unknown) => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined)

export const tapProvider: BillingProvider<TapVerifier> = {
  id: "tap",
  invoicing: "sedra",
  chargingLive: () => isChargingLive(),

  async startPurchase(_account, _plan, _cycle, opts = {}) {
    // Live (or unconfigured) mode is the production charging path: refused by the guard before anything is built.
    assertTapUsable()
    const i = opts.invoice
    if (!i) throw new FouladError("internal", "Tap purchases need a prepared invoice", { reason: "invoice_required" })
    const r = await createHostedCharge(i, { return_url: i.return_url, webhook_url: i.webhook_url, payer: i.payer, customer: i.customer })
    return { kind: "redirect", url: r.url, invoice_id: i.id, charge_id: r.charge_id }
  },
  async normalizeEvent(raw, verifier) {
    const r = raw as { body?: TapWebhook; hashstring?: string } | null
    const b = r?.body
    if (!b || typeof b !== "object" || typeof b.id !== "string") throw new FouladError("invalid_input", "Not a Tap event", { reason: "invalid_event" })
    if (!(await verifier.verify(b, r?.hashstring))) throw new FouladError("unauthenticated", "Tap hashstring does not match", { reason: "invalid_signature" })
    const live = b.live_mode === true
    if (live) assertChargingAllowed("Tap live webhook")
    const type = mapTapEvent(b)
    if (!type) return null
    const subscription = b.subscription?.id ?? b.subscription_id ?? meta(b, "subscription_id") ?? (b.object === "subscription" ? b.id : undefined)
    if (!subscription) throw new FouladError("invalid_input", "Tap event names no subscription", { reason: "invalid_event" })
    const cycle = meta(b, "cycle")
    const event: SubscriptionEvent = {
      provider: "tap",
      provider_event_id: `${b.id}:${String(b.status ?? "").toUpperCase()}`,
      provider_subscription_id: subscription,
      type,
      occurred_at: iso(b.created) ?? new Date().toISOString(),
      live,
      ...(meta(b, "tenant_id") ? { tenant_id: meta(b, "tenant_id")! } : {}),
      ...(meta(b, "plan_code") ? { plan_code: meta(b, "plan_code")! } : {}),
      ...(cycle === "monthly" || cycle === "yearly" ? { cycle } : {}),
      ...(iso(b.term?.due) && b.object === "subscription" && type !== "cancelled" ? { period_end: iso(b.term!.due) } : {}),
    }
    return event
  },
}
