import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { captureSweepEnabled, reconcileOpenCaptures } from "../lib/foulad/payment-capture-guard"

/**
 * Recovery sweep for payment captures that did not finish (payment-capture-guard.ts): attempts left `in_flight` (a crash after the intent was
 * written) or `uncertain` (the provider's answer was lost) for more than five minutes. Each is reconciled under the payment's lock, at most 25 per
 * run, never-checked attempts first and then the one checked longest ago (an attempt the provider cannot answer for cannot starve the rest): a
 * gateway provider is asked (read-only) before any capture row is believed. The money is recorded exactly once when the
 * provider shows it; an attempt the provider shows no capture for is closed as failed; one the provider cannot answer stays `uncertain` and an audit
 * entry (operations.failed) puts it in front of a person. Never a blind retry, never a live gateway (live provider modes are not contacted).
 *
 * OFF by default: it runs only with SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED=1, and SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP=1 stops it whatever else is
 * set, also between two attempts of a running sweep.
 */
async function paymentCaptureReconcile(container: MedusaContainer) {
  await withHeartbeat(container, "sedra-payment-capture-reconcile", async () =>
    captureSweepEnabled() ? reconcileOpenCaptures(container, new Date(), { halted: () => !captureSweepEnabled() }) : { checked: 0, disabled: true })
}

export default scheduledJob(paymentCaptureReconcile)

export const config = { name: "sedra-payment-capture-reconcile", schedule: "*/10 * * * *" }
