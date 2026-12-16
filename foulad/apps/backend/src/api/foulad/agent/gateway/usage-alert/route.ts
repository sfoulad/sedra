import { z } from "zod"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { FouladError } from "../../../../../lib/foulad/errors"
import { sendError } from "../../../../../lib/foulad/http"
import { verifiedGatewayUsageAlert } from "../../../../../lib/foulad/client-ip"
import { alertOnce } from "../../../../../lib/foulad/email-code-limits"

/**
 * POST /sedra/agent/gateway/usage-alert { day, metric, percent, count, misses, allowance } — the Sedra MCP gateway
 * only (x-sedra-alert-ts, x-sedra-alert-sig = HMAC-SHA256(MCP_GATEWAY_SHARED_SECRET,
 * "usage-alert:<day>:<metric>:<percent>:<count>:<misses>:<allowance>.<ts>"), at most 60 s old). Its estimated
 * Cloudflare usage for the day (metric: do = Durable Object requests, kv_read, kv_write = KV writes and deletes)
 * crossed an alert percentage of the daily allowance: one platform alert per day, metric and percentage.
 */
const Body = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), metric: z.enum(["do", "kv_read", "kv_write"]), percent: z.number().int().min(1).max(100),
  count: z.number().int().min(0), misses: z.number().int().min(0), allowance: z.number().int().min(1),
})
const WHAT = { do: "Durable Object requests", kv_read: "KV reads", kv_write: "KV writes and deletes" } as const
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const b = Body.safeParse(req.body ?? {})
    if (!b.success) throw new FouladError("invalid_input", "day, percent, count and allowance are required")
    const a = b.data
    if (!verifiedGatewayUsageAlert(req.headers as any, `${a.day}:${a.metric}:${a.percent}:${a.count}:${a.misses}:${a.allowance}`)) throw new FouladError("unauthenticated", "Not signed by the Sedra MCP gateway")
    await alertOnce(req.scope, `mcp_usage:${a.day}:${a.metric}:${a.percent}`, `MCP gateway: ${a.percent}% of the daily Cloudflare ${WHAT[a.metric]} allowance`,
      `The MCP gateway made about ${a.count} ${WHAT[a.metric]} on ${a.day} (UTC), ${a.percent}% of ${a.allowance}${a.misses ? `; ${a.misses} token lookups found nothing` : ""}. Check the gateway's mcp_token_check logs for throttled or forged tokens. Over the free allowance, further operations of that type fail until 00:00 UTC.`)
    res.setHeader("Cache-Control", "no-store")
    res.json({ ok: true })
  } catch (e) {
    sendError(res, e)
  }
}
