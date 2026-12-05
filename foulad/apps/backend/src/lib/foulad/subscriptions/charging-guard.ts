import { FouladError } from "../errors"

/**
 * PRODUCTION SUBSCRIPTION CHARGING GUARD (commercial safeguard, owner decision 2026-12-05).
 *
 * Owner decision (final, 2026-12-05): Tap Payments is Sedra's subscription billing provider; Apple In-App Purchase only if
 * App Store compliance requires it. "Complete sandbox testing before real charging." Real charging therefore starts only
 * after Tap sandbox acceptance is complete: the whole flow (hosted first charge, saved-method renewals, webhook,
 * proration, fees) runs end to end in Tap sandbox mode first, with no real money.
 *
 * While this constant is false:
 *  - every provider path that would take real money (Apple production, Tap live, manual invoicing) refuses with
 *    FouladError reason `subscription_charging_not_enabled`; nothing is charged and nothing is recorded as paid;
 *  - platform billing stays in sandbox mode and the public catalogue keeps `billing_live: false`;
 *  - sandbox subscription changes still work, so merchants can choose packages and trials run.
 *
 * It is a code constant on purpose: there is NO environment flag, setting or admin switch for it. Only the owner's
 * commercial decision, taken as a reviewed code change to this one line, activates production charging. A unit test
 * fails when the value changes so the change cannot slip through unnoticed.
 */
export const SUBSCRIPTION_CHARGING_LIVE: boolean = false

/** Whether production subscription charging is active. Everything asks this function, never the constant directly. */
export function isChargingLive(): boolean {
  return chargingOverride ?? SUBSCRIPTION_CHARGING_LIVE
}

let chargingOverride: boolean | null = null
/**
 * TEST ONLY. Lets a test exercise what happens after the constant is flipped, without editing it. It is an injected value,
 * not a setting: it exists only while a test runner is present (JEST_WORKER_ID) and throws anywhere else, and no
 * environment variable reaches it. Pass null to restore the constant.
 */
export function setChargingLiveOverrideForTests(v: boolean | null): void {
  if (!process.env.JEST_WORKER_ID) throw new Error("setChargingLiveOverrideForTests is for tests only")
  chargingOverride = v
}

/**
 * Refuses a path that would take real money while charging is not live. `what` names the path for the message
 * (for example "Apple production purchase", "Tap live charge").
 */
export function assertChargingAllowed(what: string): void {
  if (isChargingLive()) return
  throw new FouladError(
    "forbidden",
    `${what} is not enabled: Sedra does not charge for subscriptions yet`,
    { reason: "subscription_charging_not_enabled", path: what }
  )
}
