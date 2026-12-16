import { appRoute } from "../../../_route"
import { runCap } from "../../../_cap"

/**
 * GET …/subscription — the business's Sedra subscription (owners and managers): plan, cycle, status, trial { ends_at, used },
 * grace_ends_at, cancel_at_period_end, scheduled_change, provider, payment_method { kind, brand, last4, auto_renew_supported },
 * auto_renews, open_invoice, charging_live and available_providers (Tap first). Contract: docs/contracts/subscriptions.md.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => runCap(req, ctx, "subscription.get", {}))
