import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { clientIp } from "../../../../../lib/foulad/client-ip"
import { FouladError } from "../../../../../lib/foulad/errors"
import { sendError } from "../../../../../lib/foulad/http"
import { rateLimit } from "../../../../../lib/foulad/rate-limit"
import { handleTapWebhook } from "../../../../../lib/foulad/subscriptions/tap-flow"

/**
 * POST /sedra/billing/webhooks/tap — Tap's notification for PLATFORM billing (what a business pays Sedra), public and
 * unauthenticated by design: the `hashstring` header is verified with Sedra's billing key, then the charge is re-read from Tap
 * and matched to OUR stored invoice; the payload's tenant and account must agree with the invoice or the call is refused
 * (403 tenant_mismatch). A replay is a no-op. Not the merchant gateway webhook. Contract: docs/contracts/subscriptions.md.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const rl = rateLimit(`billing-webhook:tap:${clientIp(req as any)}`, 300)
    if (!rl.allowed) throw new FouladError("rate_limited", "Too many requests", { retry_after_ms: rl.retryAfterMs ?? 60_000 })
    res.setHeader("Cache-Control", "no-store")
    res.status(200).json(await handleTapWebhook(req.scope, req.headers as any, req.body))
  } catch (e) {
    sendError(res, e)
  }
}
