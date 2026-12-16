import crypto from "crypto"
import { FouladError } from "../../errors"
import { assertChargingAllowed, isChargingLive } from "../charging-guard"
import type { BillingProvider } from "./types"
import { SubscriptionEventSchema } from "./types"
import type { SubscriptionEvent } from "../types"

/**
 * Manual billing: Sedra invoices the business (bank transfer) and a platform administrator records the payment. It
 * collects real money, so it is refused while production charging is off. Events are entered by platform
 * administrators only (never by a client) and take the same normalized shape.
 */
export const manualProvider: BillingProvider<void> = {
  id: "manual",
  invoicing: "sedra",
  chargingLive: () => isChargingLive(),
  startPurchase() {
    assertChargingAllowed("Manual subscription invoicing")
    return { kind: "manual", reference: `manual-${crypto.randomUUID()}` }
  },
  async normalizeEvent(raw) {
    const p = SubscriptionEventSchema.safeParse(raw)
    if (!p.success || p.data.provider !== "manual") throw new FouladError("invalid_input", "Not a manual subscription event", { reason: "invalid_event" })
    assertChargingAllowed("Manual subscription event")
    return { ...p.data, live: true } as SubscriptionEvent
  },
}
