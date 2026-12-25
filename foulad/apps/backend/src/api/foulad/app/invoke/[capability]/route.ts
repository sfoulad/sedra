import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import "../../../../../lib/foulad/capabilities"
import { appActor } from "../../../../../lib/foulad/app-auth"
import { withRequestContext } from "../../../../../lib/foulad/authz"
import { applyActAs } from "../../../../../lib/foulad/act-as"
import { invoke, resolveTenant } from "../../../../../lib/foulad/pipeline"
import { clientReadsCurrencyReports } from "../../../../../lib/foulad/app-client"
import { LEGACY_APP_REPORTS, legacyAppReport } from "../../../../../lib/foulad/currency-reports"
import { getCapability } from "../../../../../lib/foulad/registry"
import { sendError, statusFor } from "../../../../../lib/foulad/http"
import { FouladError } from "../../../../../lib/foulad/errors"

/**
 * POST /foulad/app/invoke/:capability { tenant, input, idempotency_key, dry_run, reason }
 * The app runs the same governed capabilities as AI assistants, as a human (role-checked, audited).
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    // Platform powers only for platform-only capabilities (audited by the pipeline); every business capability runs in
    // the merchant context, by membership, for platform administrators too.
    const platform = getCapability(String(req.params.capability))?.platformOnly === true
    const session = await appActor(req.scope, req.headers.authorization)
    let actor = withRequestContext(session.actor, req.headers as any, req.query as any, { platform })
    if (!platform) actor = await applyActAs(req.scope, actor, req.headers as any, session.sessionId)
    const b = (req.body ?? {}) as any
    const r = await invoke(req.scope, actor, { capability: req.params.capability, tenant: b.tenant, input: b.input, idempotency_key: b.idempotency_key ?? (req.headers["idempotency-key"] as string), dry_run: b.dry_run, reason: b.reason }, { channel: "app" })
    // Temporary: app builds without the grouped header never get a multi-currency figure shown as a total.
    if (r.ok && r.data && LEGACY_APP_REPORTS.has(req.params.capability) && !clientReadsCurrencyReports(req.headers as any)) {
      const tenant = b.tenant ? await resolveTenant(req.scope, b.tenant) : null
      const legacy = legacyAppReport(req.params.capability, r.data, tenant?.default_currency_code ?? null)
      if (legacy.updateRequired === true) throw new FouladError("unprocessable", "This report needs a newer version of the app", { reason: "app_update_required" })
      r.data = legacy.data
    }
    res.setHeader("Cache-Control", "no-store")
    res.status(statusFor(r)).json(r)
  } catch (e) {
    sendError(res, e)
  }
}
