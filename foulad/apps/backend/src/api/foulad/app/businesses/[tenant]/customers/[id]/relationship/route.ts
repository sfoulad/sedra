import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { inputOf, invokeForApp } from "../../../../../../../../lib/foulad/app-invoke"

/**
 * POST /sedra/app/businesses/{tenant}/customers/{id}/relationship { status?, marketing_consent?: false, communication_preferences?, reason?, idempotency_key?, dry_run? }
 * — block or unblock a customer of this business, withdraw their marketing consent or set the channels the business may use
 * (capability customers.relationship.set; permission customers.manage, default manager; a reason code is required to block or
 * withdraw consent). Giving consent is only the customer's own action. Audited; shown in GET customers/{id}/history.
 */
export const POST = appRoute({ limit: 60, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => invokeForApp(req, ctx!, "customers.relationship.set", { ...inputOf(b), customer_id: String(req.params.id) }, b))
