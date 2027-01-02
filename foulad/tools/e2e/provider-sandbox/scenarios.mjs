/**
 * Provider-independent scenario definitions for the provider sandbox runner, grouped under the eight areas the owner
 * requires. A scenario says WHAT must hold, which lifecycle variants it applies to and what it needs; it carries no
 * provider code. Bindings (which provider runs or skips it, and why) are resolved by resolve() from providers.mjs.
 *
 * `lifecycles`: the provider lifecycles the scenario applies to (single_step, authorise_capture).
 * `needs`: capabilities the provider or the environment must have; a missing one skips the scenario with a reason.
 * `standin`: per provider, patterns naming the checks of the existing local stand-in suites that cover the scenario
 *   (gateways-acceptance.mjs, gateways-sandbox-acceptance.mjs). Without a match the scenario is not covered locally.
 * `conditional`: the scenario exercises behaviour added by a separate change (payment capture choke point, PR #429);
 *   it is planned, and a run that cannot observe that behaviour records it as skipped.
 */
export const AREAS = Object.freeze([
  "authorisation_capture",
  "duplicate_prevention",
  "failed_uncertain",
  "refunds_reversals",
  "fees_settlements",
  "vat_reconciliation",
  "webhooks_recovery",
  "merchant_tenant_isolation",
])

const BOTH = ["single_step", "authorise_capture"]
const every = (re) => ({ tap: [re], credimax: [re], benefit: [re] })

export const SCENARIOS = Object.freeze([
  // 1. Authorisation and capture
  { id: "auth.single_step_purchase", area: "authorisation_capture", lifecycles: ["single_step"], needs: ["status_lookup"],
    title: "A single-step payment completes the order only after the provider's own record shows it paid",
    steps: ["create a cart and a hosted payment session for the synthetic merchant", "shopper returns without paying: completing the cart must fail", "provider reports the payment captured: completing the cart creates exactly one order"],
    standin: { tap: [/hosted checkout: redirect/, /tap: success completes only/], credimax: [/credimax: success completes only/], benefit: [/benefit: completes only after the server inquiry confirms/, /benefit: a genuine-looking CAPTURED browser result never completes/] } },
  { id: "auth.authorise_then_capture", area: "authorisation_capture", lifecycles: ["authorise_capture"], needs: ["status_lookup", "authorise_capture_api"],
    title: "An authorisation holds the amount; capture takes exactly the authorised amount and the order completes on capture, not on authorisation",
    steps: ["authorise the payment: the order stays unpaid", "capture the exact amount: the order is paid once", "capture more than the authorised amount: refused"], standin: {} },
  { id: "auth.void_uncaptured", area: "authorisation_capture", lifecycles: ["authorise_capture"], needs: ["authorise_capture_api"],
    title: "Voiding an uncaptured authorisation releases the hold and never marks the order paid", steps: ["authorise", "void", "order stays unpaid and reconciliation shows no capture"], standin: {} },
  { id: "auth.amount_mismatch_refused", area: "authorisation_capture", lifecycles: BOTH, needs: ["status_lookup"],
    title: "A provider amount or currency that differs from the session never completes the order",
    steps: ["provider reports a captured payment for a different amount", "completing the cart is refused and an amount_mismatch event is recorded"],
    standin: { tap: [/tampered amount at the provider is refused/], credimax: [/credimax: wrong amount at the provider is refused/], benefit: [/benefit: an inquiry for another amount/] } },

  // 2. Duplicate transaction prevention
  { id: "dup.repeat_completion", area: "duplicate_prevention", lifecycles: BOTH, needs: ["status_lookup"],
    title: "Completing a paid cart again, or replaying the provider return, returns the same order and never a second order or capture",
    steps: ["complete the paid cart twice", "replay the provider return", "one order, one captured payment"],
    standin: { tap: [/tap: duplicate completion returns the same order/], credimax: [/credimax: duplicate completion returns the same order/], benefit: [/benefit: completes only after the server inquiry confirms/] } },
  { id: "dup.concurrent_capture", area: "duplicate_prevention", lifecycles: BOTH, needs: ["status_lookup"], conditional: "pr_429",
    title: "Concurrent capture requests for one payment collapse into one capture (one attempt key per payment)",
    steps: ["fire staff, webhook and return captures for one payment at once", "exactly one provider capture and one capture record; the others report replayed"], standin: {} },

  // 3. Failed and uncertain payments
  { id: "fail.declined", area: "failed_uncertain", lifecycles: BOTH, needs: ["status_lookup"],
    title: "A declined payment never completes the order", steps: ["provider reports a decline", "completing the cart is refused; the cart can be paid again"],
    standin: { tap: [/tap: declined payment never completes/], credimax: [/credimax: declined payment never completes/], benefit: [/benefit: an inquiry for another amount, a decline/] } },
  { id: "fail.cancelled", area: "failed_uncertain", lifecycles: BOTH, needs: ["status_lookup"],
    title: "A cancelled payment never completes the order", steps: ["shopper cancels at the provider", "completing the cart is refused"],
    standin: { tap: [/tap: cancelled payment never completes/], credimax: [/credimax: cancelled payment never completes/], benefit: [] } },
  { id: "fail.abandoned_expired", area: "failed_uncertain", lifecycles: BOTH, needs: ["status_lookup"],
    title: "An abandoned or expired payment (no provider result) never completes the order", steps: ["no result is ever delivered", "completing the cart is refused"],
    standin: { tap: [/tap: expired or abandoned payment/], credimax: [/credimax: expired or abandoned payment/], benefit: [] } },
  { id: "uncertain.unrecognised_status_pending", area: "failed_uncertain", lifecycles: BOTH, needs: ["status_lookup", "unrecognised_status_pending"],
    title: "An unrecognised or still-pending provider status is neither completed nor treated as final", steps: ["provider answers an unrecognised status", "order stays unpaid; a later status read can still complete it"], standin: {} },
  { id: "uncertain.lost_confirmation", area: "failed_uncertain", lifecycles: BOTH, needs: ["status_lookup"], conditional: "pr_429",
    title: "A capture whose provider answer was lost blocks a blind retry until the provider has been asked",
    steps: ["interrupt the capture after the provider may have taken the money", "a retry is refused while the attempt is in flight or uncertain", "the inquiry settles it exactly once"], standin: {} },

  // 4. Refunds and reversals
  { id: "refund.approved_partial", area: "refunds_reversals", lifecycles: BOTH, needs: ["refund_api"],
    title: "A refund needs human approval, then reaches the provider once for the approved amount",
    steps: ["request a partial refund: pending approval, nothing sent", "a person approves: the provider receives one refund of that amount"],
    standin: { tap: [/refund goes through approval, then to the provider/], credimax: [/credimax: refund needs human approval/], benefit: [] } },
  { id: "refund.retry_idempotent", area: "refunds_reversals", lifecycles: BOTH, needs: ["refund_api", "refund_lookup"],
    title: "Retrying a refund with the same idempotency key never refunds twice", steps: ["approve a refund, repeat the request with the same key", "the provider shows one refund"], standin: {} },
  { id: "refund.over_refund_refused", area: "refunds_reversals", lifecycles: BOTH, needs: ["refund_api"],
    title: "A refund above the captured amount is refused before the provider is called", steps: ["request a refund larger than what remains", "refused; no provider call"], standin: {} },
  { id: "reversal.provider_side_visible", area: "refunds_reversals", lifecycles: BOTH, needs: ["status_lookup", "manual_portal_action"],
    title: "A reversal made in the provider's portal shows up as a reconciliation mismatch, never as a silent change to the order",
    steps: ["(manual) reverse the test payment in the provider portal", "reconciliation reports the mismatch; the Sedra order is unchanged"], standin: {} },

  // 5. Provider fees and settlements
  { id: "fees.provider_fee_recorded", area: "fees_settlements", lifecycles: BOTH, needs: ["fee_api"],
    title: "The provider fee of a captured payment is recorded separately from the merchant's money", steps: ["read the provider fee for a captured test payment", "the fee is recorded and the net amount matches"], standin: {} },
  { id: "settlement.report_matches_captures", area: "fees_settlements", lifecycles: BOTH, needs: ["settlement_api"],
    title: "A settlement report equals captures minus refunds minus fees for the period", steps: ["read the settlement report", "totals match captures, refunds and fees per currency"], standin: {} },

  // 6. VAT and accounting reconciliation
  { id: "recon.payments_match_provider", area: "vat_reconciliation", lifecycles: BOTH, needs: ["status_lookup"],
    title: "Read-only payment reconciliation matches captured and refunded amounts with the provider's records", steps: ["capture and partially refund a test payment", "reconciliation reports the row as matched"],
    standin: { tap: [/refund goes through approval, then to the provider; reconciliation matches/], credimax: [], benefit: [] } },
  { id: "vat.captured_order_ledger", area: "vat_reconciliation", lifecycles: BOTH, needs: ["status_lookup", "accounting_enabled"],
    title: "A captured order's VAT and ledger entries equal the invoice, and a refund posts the matching credit", steps: ["capture an order with VAT", "compare order tax, invoice and ledger", "refund and compare the credit"], standin: {} },

  // 7. Webhooks and recovery after interruption
  { id: "webhook.bad_signature_rejected", area: "webhooks_recovery", lifecycles: BOTH, needs: ["webhook_signature"],
    title: "A webhook with a wrong or missing signature changes nothing", steps: ["post an unsigned and a wrongly signed notification to the local backend", "both are refused and the payment is unchanged"], standin: {} },
  { id: "webhook.redelivery_recorded_once", area: "webhooks_recovery", lifecycles: BOTH, needs: ["webhook_signature", "status_lookup"],
    title: "A signed notification delivered twice is recorded once and the status is re-read from the provider", steps: ["post the same signed notification twice", "one webhook_received event; the order completes at most once"], standin: {} },
  { id: "webhook.provider_delivery", area: "webhooks_recovery", lifecycles: BOTH, needs: ["webhook_signature", "public_callback"],
    title: "The provider's own notification reaches Sedra and completes the order without the shopper returning", steps: ["register a reachable callback", "pay at the provider; the provider calls back"], standin: {} },
  { id: "recovery.shopper_never_returns", area: "webhooks_recovery", lifecycles: BOTH, needs: ["status_lookup"],
    title: "A paid session whose shopper never came back completes when the cart is completed, by reading the provider", steps: ["pay at the provider, skip the return", "complete the cart: the provider is read and the order is created"],
    // Only BENEFIT's check completes the cart without ever calling the return route; Tap and CrediMax checks call it.
    standin: { tap: [], credimax: [], benefit: [/benefit: completes only after the server inquiry confirms/] } },

  // 8. Merchant and tenant isolation
  { id: "iso.live_refused", area: "merchant_tenant_isolation", lifecycles: BOTH, needs: [],
    title: "A live-mode account is refused for the synthetic merchant", steps: ["create a live account: refused (403)"], standin: every(/accounts: live refused, sandbox connected/) },
  { id: "iso.live_credentials_refused_in_sandbox", area: "merchant_tenant_isolation", lifecycles: BOTH, needs: [],
    title: "Live-mode credentials are never accepted by a sandbox account", steps: ["create a sandbox account with live-prefixed credentials: refused (400)"], standin: { tap: [/tap sandbox account: live keys refused/], credimax: [], benefit: [] } },
  { id: "iso.secrets_never_echoed", area: "merchant_tenant_isolation", lifecycles: BOTH, needs: [],
    title: "Credentials are never echoed by the API, the audit history, or to AI", steps: ["read account, events and AI views after connecting", "no credential value appears"], standin: { tap: [/accounts: live refused, sandbox connected/, /gateway events are recorded without secrets/], credimax: [/accounts: live refused, sandbox connected/, /gateway events are recorded without secrets/], benefit: [/accounts: live refused, sandbox connected/, /gateway events are recorded without secrets/] } },
  { id: "iso.merchant_credentials_not_crossed", area: "merchant_tenant_isolation", lifecycles: BOTH, needs: ["status_lookup"],
    title: "A payment for one synthetic merchant uses that merchant's account only, never another merchant's", steps: ["connect accounts on qa-shop and qa-market", "pay on qa-shop: only its account is used; qa-market sees nothing"], standin: {} },
  { id: "iso.cross_tenant_session_refused", area: "merchant_tenant_isolation", lifecycles: BOTH, needs: ["status_lookup"],
    title: "A merchant cannot read, confirm or refund another merchant's payment", steps: ["use qa-market credentials on a qa-shop payment, refund and reconciliation", "all refused"], standin: {} },
])

/**
 * Resolves one scenario for one provider. Returns { status: "run" | "skip", reason, conditional? }.
 * Skip reasons are always non-empty and quote the lifecycle or the missing capability.
 */
export function resolve(scenario, providerId, spec, reasons) {
  if (!scenario.lifecycles.includes(spec.lifecycle)) {
    return { status: "skip", reason: `Applies to ${scenario.lifecycles.join(" or ")} payments; ${providerId} is ${spec.lifecycle} (${reasons.lifecycles[spec.lifecycle]})` }
  }
  for (const n of scenario.needs) {
    if (!spec.capabilities.includes(n)) return { status: "skip", reason: `${reasons.needs[n] ?? n} (${n})` }
  }
  return { status: "run", ...(scenario.conditional ? { conditional: scenario.conditional } : {}) }
}
