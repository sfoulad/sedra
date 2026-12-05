import crypto from "crypto"
import { FouladError } from "../../errors"
import type { BillingProvider } from "./types"
import { SubscriptionEventSchema } from "./types"
import type { SubscriptionEvent } from "../types"

/**
 * The sandbox provider: applies purchases at once and moves no money. It is the only provider that works while
 * production charging is off, so merchants can choose packages and trials run.
 */
export const sandboxProvider: BillingProvider<void> = {
  id: "sandbox",
  invoicing: "sedra",
  chargingLive: () => false,
  startPurchase(account, plan, cycle, opts = {}) {
    const now = opts.now ?? new Date()
    const event: SubscriptionEvent = {
      provider: "sandbox",
      provider_event_id: `sandbox:${opts.event_id ?? crypto.randomUUID()}`,
      tenant_id: account.tenant_id,
      provider_subscription_id: `sandbox:${account.tenant_id}`,
      type: opts.direction === "upgrade" ? "plan_changed" : "purchased",
      plan_code: plan.code,
      cycle,
      occurred_at: now.toISOString(),
      live: false,
    }
    return { kind: "applied", event }
  },
  async normalizeEvent(raw) {
    const p = SubscriptionEventSchema.safeParse(raw)
    if (!p.success || p.data.provider !== "sandbox") throw new FouladError("invalid_input", "Not a sandbox subscription event", { reason: "invalid_event" })
    return { ...p.data, live: false } as SubscriptionEvent
  },
}
