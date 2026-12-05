import { FouladError } from "../../errors"
import type { ProviderId } from "../types"
import { PROVIDER_IDS } from "../types"
import type { BillingProvider } from "./types"
import { sandboxProvider } from "./sandbox"
import { appleProvider } from "./apple"
import { tapProvider } from "./tap"
import { manualProvider } from "./manual"
import { isChargingLive } from "../charging-guard"
import { tapUsableNow } from "../tap-billing"

export type { BillingProvider, Invoicing, PurchaseInstruction } from "./types"
export { SubscriptionEventSchema } from "./types"

const REGISTRY: Record<ProviderId, BillingProvider<any>> = { sandbox: sandboxProvider, apple: appleProvider, tap: tapProvider, manual: manualProvider }

export function getProvider(id: string): BillingProvider<any> {
  if (!(PROVIDER_IDS as readonly string[]).includes(id)) throw new FouladError("invalid_input", `Unknown billing provider: ${id}`, { reason: "unknown_provider" })
  return REGISTRY[id as ProviderId]
}

/** Tap first (the primary provider), then the App Store adapter, the internal sandbox and manual invoicing. */
export const PROVIDER_ORDER: readonly ProviderId[] = ["tap", "apple", "sandbox", "manual"]

/**
 * The providers the app may show, Tap first: id, who invoices, `live` (real money moves: false while the guard is off) and
 * `available` (can be used right now: Tap when configured and allowed by the guard, and the internal sandbox only while charging
 * is off).
 */
export const availableProviders = () => PROVIDER_ORDER.map((id) => ({
  id, invoicing: REGISTRY[id].invoicing, live: REGISTRY[id].chargingLive(),
  // The internal sandbox moves no money, so it is never offered once real charging is live.
  available: (id === "sandbox" && !isChargingLive()) || (id === "tap" && tapUsableNow()),
}))
