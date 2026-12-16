import { z } from "zod"
import { appRoute } from "../../_route"
import { issueQaStorefrontLink } from "../../../../../lib/foulad/qa-storefront-link"

/**
 * POST /sedra/app/qa/storefront-link { business: handle | id, ttl_minutes?: 1..1440 } — a private, signed, expiring link that opens ONE
 * test business's storefront (settings.test_business = true) on a real phone. Platform administrators and QA identities only; a real
 * business answers 404. The link is honoured only by the storefront for that business, is never indexed or cached, and puts the shopper
 * session in the D15 QA context (SEDRA_CUSTOMER_AUTH_V2=qa). Default 8 hours, at most 24.
 */
export const POST = appRoute({ limit: 10, body: z.object({ business: z.string().min(2).max(64), ttl_minutes: z.number().int().min(1).max(1440).optional() }).strict() }, async (req, b, ctx) =>
  issueQaStorefrontLink(req.scope, ctx!.actor, b)
)
