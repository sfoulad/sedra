/**
 * Test seam for the generic release machinery (dependency order, digest binding, payload immutability, tenant isolation, row locks).
 * It registers a SYNTHETIC hold reason in the release catalogue of this test process only, so those mechanics stay covered without any
 * real reason that the owner has withheld (erp_booking_unconfirmed is not releasable). Import it FIRST in a spec, before anything that loads
 * capabilities/accounting.ts (its reasons enum is built when that module loads). Production code never imports this file.
 */
import { RELEASE_CATALOGUE, RELEASE_REASONS } from "../../erp/release-allowlist"

export const SYNTHETIC_HOLD = "erp_synthetic_hold"
const TYPES = ["deposit.received", "order.invoiced", "order.cancelled", "payment.captured", "payment.refunded", "payment.reversed"]
;(RELEASE_CATALOGUE as Record<string, readonly string[]>)[SYNTHETIC_HOLD] = TYPES
if (!RELEASE_REASONS.includes(SYNTHETIC_HOLD)) RELEASE_REASONS.push(SYNTHETIC_HOLD)
