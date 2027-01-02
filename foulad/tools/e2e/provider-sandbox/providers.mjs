/**
 * What each provider adapter (apps/backend/src/lib/foulad/gateways) actually supports, read from the adapter bodies:
 * - lifecycle: every adapter sends a single-step purchase (Tap a charge on source src_all, CrediMax interaction
 *   operation PURCHASE, BENEFIT action 1). None exposes a separate authorise, capture or void call, so the
 *   authorise-then-capture lifecycle is a variant the runner models but no current adapter implements.
 * - capabilities: facts the scenarios depend on. A scenario whose needs are not all present is skipped with a reason.
 */
export const LIFECYCLES = Object.freeze({
  single_step: "The provider takes payment in one step (purchase); there is no separate authorisation and capture.",
  authorise_capture: "The provider authorises first and captures later (separate calls).",
})

export const PROVIDER_SPECS = Object.freeze({
  tap: {
    lifecycle: "single_step",
    capabilities: ["status_lookup", "refund_api", "refund_lookup", "webhook_signature", "unrecognised_status_pending"],
    credentials: "SANDBOX_TAP_SECRET_KEY, SANDBOX_TAP_PUBLISHABLE_KEY",
  },
  credimax: {
    lifecycle: "single_step",
    capabilities: ["status_lookup", "refund_api", "refund_lookup", "webhook_signature", "unrecognised_status_pending"],
    credentials: "SANDBOX_CREDIMAX_MERCHANT_ID, SANDBOX_CREDIMAX_API_PASSWORD (SANDBOX_CREDIMAX_WEBHOOK_SECRET for webhooks)",
  },
  benefit: {
    lifecycle: "single_step",
    // Every adapter maps an unrecognised status to pending (Tap UNKNOWN, CrediMax unlisted states, BENEFIT unlisted results and inquiry errors).
    // BENEFIT: no webhook, no refund (refused until a server-confirmed transaction exists), status only by Sedra's own inquiry.
    capabilities: ["status_lookup", "unrecognised_status_pending"],
    credentials: "SANDBOX_BENEFIT_TRANPORTAL_ID, SANDBOX_BENEFIT_TRANPORTAL_PASSWORD, SANDBOX_BENEFIT_RESOURCE_KEY",
  },
})

/** Reasons recorded when a scenario needs something that is not available. */
export const NEED_REASONS = Object.freeze({
  authorise_capture_api: "No adapter exposes a separate authorise, capture or void call (all three send a single-step purchase).",
  status_lookup: "The adapter has no server-side status lookup.",
  refund_api: "The adapter does not support refunds (BENEFIT refunds are refused until a server-confirmed transaction exists).",
  refund_lookup: "The adapter has no refund status lookup.",
  webhook_signature: "The provider has no signed webhook in its adapter.",
  unrecognised_status_pending: "The adapter does not hold an unrecognised provider status as pending.",
  fee_api: "No adapter reads provider fees; the owner must supply a fee and settlement report format.",
  settlement_api: "No adapter reads provider settlements; the owner must supply a settlement report format.",
  public_callback: "A provider-originated callback cannot reach a loopback-only runner (no tunnels are opened).",
  manual_portal_action: "Needs an action in the provider's merchant portal; it is recorded as a manual step, never automated.",
  accounting_enabled: "Accounting sync is off by default; it is enabled only in the dedicated synthetic sandbox environment.",
  pr_429: "Needs the payment capture choke point (PR #429: attempt records, idempotent capture, inquiry before finishing an interrupted capture); not present on this base.",
})
