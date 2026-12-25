import type { MedusaResponse } from "@medusajs/framework/http"
import { FouladError } from "./errors"
import { diagnosticLine } from "./safe-error"
import type { InvokeResult } from "./pipeline"

export function sendError(res: MedusaResponse, e: unknown) {
  const err = e instanceof FouladError ? e : new FouladError("internal", "Unexpected error")
  if (!(e instanceof FouladError)) console.error(diagnosticLine(e, (res as any).req))   // no message text: an error message can carry query parameters or personal data
  res.status(err.status).json({ ok: false, status: "error", error: err.toJSON() })
}

export function statusFor(r: InvokeResult) {
  if (r.ok) return r.status === "pending_approval" ? 202 : 200
  const code = r.error?.code
  return ({ unauthenticated: 401, forbidden: 403, tenant_forbidden: 403, not_a_member: 403, not_found: 404, rate_limited: 429, idempotency_conflict: 409, conflict: 409, internal: 500, unavailable: 503, report_window_too_large: 422, unprocessable: 422 } as any)[code ?? ""] ?? 400
}
