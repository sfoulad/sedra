import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import "../../../../../../../lib/foulad/capabilities"
import { appActor } from "../../../../../../../lib/foulad/app-auth"
import { withRequestContext } from "../../../../../../../lib/foulad/authz"
import { applyActAs } from "../../../../../../../lib/foulad/act-as"
import { invoke } from "../../../../../../../lib/foulad/pipeline"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { sendError } from "../../../../../../../lib/foulad/http"
import { rateLimit } from "../../../../../../../lib/foulad/rate-limit"
import { clientIp } from "../../../../../../../lib/foulad/client-ip"
import { looksLikeApiCredential } from "../../../../../../../lib/foulad/merchant-only"

/**
 * GET …/inventory/export[?product_id=…][&location_id=…][&format=json] — current stock levels as a CSV file
 * (UTF-8 with BOM, CRLF) for editing and importing again with POST …/inventory/import. Same rules as
 * inventory.levels.export (viewers and up; vendor seats see only their own products). `format=json` returns the
 * capability result ({ filename, columns, row_count, csv, … }) instead of the file. Private, never cached.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const rl = rateLimit(`app:${req.path}:${clientIp(req as any)}`, 30)
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((rl.retryAfterMs ?? 60_000) / 1000))))
      throw new FouladError("rate_limited", "Too many requests", { retry_after_ms: rl.retryAfterMs ?? 60_000, limit: 30, window_seconds: 60, per: "ip_and_endpoint" })
    }
    if (looksLikeApiCredential(req.headers.authorization)) throw new FouladError("forbidden", "API and AI connection credentials cannot use the Sedra app API", { reason: "api_credential_not_allowed" })
    const session = await appActor(req.scope, req.headers.authorization)
    const actor = await applyActAs(req.scope, withRequestContext(session.actor, req.headers as any, req.query as any), req.headers as any, session.sessionId)
    const q = req.query as Record<string, unknown>
    const input: Record<string, string> = {}
    for (const k of ["product_id", "location_id"]) if (typeof q[k] === "string" && q[k]) input[k] = q[k] as string
    const r: any = await invoke(req.scope, actor, { capability: "inventory.levels.export", tenant: req.params.tenant, input }, { channel: "app" })
    if (!r.ok) throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
    res.setHeader("Cache-Control", "private, no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    if (q.format === "json") {
      res.json(r.data)
      return
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8")
    res.setHeader("Content-Disposition", `attachment; filename="${String(r.data.filename).replace(/[^\w.\- ]/g, "_")}"`)
    res.setHeader("X-Sedra-Row-Count", String(r.data.row_count))
    res.status(200).send(r.data.csv)
  } catch (e) {
    sendError(res, e)
  }
}
