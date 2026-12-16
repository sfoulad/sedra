import { z } from "zod"
import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { DeviceUsageEvent, MAX_EVENTS_PER_CALL } from "../../../../../../../lib/foulad/apple-fm/device-usage"

/**
 * POST …/ai/device-usage { events: [{ task, locale, outcome, latency_ms, model, count?, input_tokens?, output_tokens?, unavailable_reason? }] }
 * with an Idempotency-Key header (or body idempotency_key; required) (operator)
 * — counts on-device AI usage apart from cloud usage; no text is accepted or stored (ai.device_usage.record).
 * Rate limited per IP and endpoint (30 per minute) and per person in its own bucket (20 per minute).
 */
export const POST = appRoute(
  { limit: 30, body: z.object({ events: z.array(DeviceUsageEvent).min(1).max(MAX_EVENTS_PER_CALL), idempotency_key: z.string().min(8).max(128).optional() }).strict() },
  async (req, b, ctx) => {
    // Required (header Idempotency-Key or body idempotency_key): a retried batch must never be counted twice.
    const { key, input } = appWriteKey(req, b, "device-usage")
    if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (a UUID per batch, reused on retry)", { reason: "idempotency_key_required" })
    return runCap(req, ctx, "ai.device_usage.record", { events: input.events }, { write: true, key })
  }
)

/** GET …/ai/device-usage?period=YYYY-MM — on-device usage counts for a month (ai.device_usage.summary). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const p = (req.query as any).period
  return runCap(req, ctx, "ai.device_usage.summary", p ? { period: String(p) } : {})
})
