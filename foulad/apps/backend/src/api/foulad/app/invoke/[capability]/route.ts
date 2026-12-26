import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import "../../../../../lib/foulad/capabilities"
import { appActor } from "../../../../../lib/foulad/app-auth"
import { withRequestContext } from "../../../../../lib/foulad/authz"
import { applyActAs } from "../../../../../lib/foulad/act-as"
import { invoke, resolveTenant } from "../../../../../lib/foulad/pipeline"
import { LEGACY_CURRENCY_REPORTS_FALLBACK, clientReadsCompleteness, clientReadsCurrencyReports, incompleteReportRefusal } from "../../../../../lib/foulad/app-client"
import { INCOMPLETE_REFUSED_REPORTS, LEGACY_APP_REPORTS, groupedClientWithoutCompleteness, legacyAppReport, reportDeclaresIncomplete } from "../../../../../lib/foulad/currency-reports"
import { getCapability } from "../../../../../lib/foulad/registry"
import { sendError, statusFor } from "../../../../../lib/foulad/http"
import { FouladError } from "../../../../../lib/foulad/errors"
import { audit } from "../../../../../lib/foulad/admin-audit"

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
    // Temporary (REMOVE-WHEN: see LEGACY_CURRENCY_REPORTS_FALLBACK): app builds without the grouped header never get a
    // multi-currency figure shown as a total. This layer only reshapes a read that already succeeded: it must never turn
    // it into a failure other than its own deliberate app_update_required.
    const capability = String(req.params.capability)
    // With the legacy layer switched off the refusal stays: the switch relaxes currency handling only, never shows an incomplete
    // report as final. The briefing keeps its sibling shape (today and yesterday null).
    const incomplete = r.ok && !!r.data && !clientReadsCompleteness(req.headers as any) && (
      INCOMPLETE_REFUSED_REPORTS.has(capability) ? (r.data as any).completeness === "incomplete"
        : !LEGACY_CURRENCY_REPORTS_FALLBACK && LEGACY_APP_REPORTS.has(capability) && reportDeclaresIncomplete(capability, r.data))
    if (incomplete && capability === "reports.daily_briefing") r.data = { ...(r.data as any), today: null, yesterday: null }
    else if (incomplete) {
      let tenantId: string | null = null
      if (typeof b.tenant === "string") { try { tenantId = (await resolveTenant(req.scope, b.tenant))?.id ?? null } catch { tenantId = null } }
      await audit(req.scope, actor, tenantId, "app.legacy_currency_view_refused", "read", { capability, reason: "report_incomplete", client_sends_grouped: clientReadsCurrencyReports(req.headers as any), client_sends_completeness: false }, { refused: true })
      throw incompleteReportRefusal()
    }
    if (LEGACY_CURRENCY_REPORTS_FALLBACK && r.ok && r.data && LEGACY_APP_REPORTS.has(capability) && !clientReadsCompleteness(req.headers as any)) {
      const grouped = clientReadsCurrencyReports(req.headers as any)
      // Only the vendor list needs the business's default currency, and only a tenant reference given as a string can be resolved.
      let defaultCurrency: string | null = null
      if (capability === "marketplace.vendors.list" && typeof b.tenant === "string") {
        try { defaultCurrency = (await resolveTenant(req.scope, b.tenant))?.default_currency_code ?? null } catch { defaultCurrency = null }
      }
      const legacy = grouped ? groupedClientWithoutCompleteness(capability, r.data) : legacyAppReport(capability, r.data, defaultCurrency)
      // The audited read already succeeded, so the refusal is audited too (actor, capability, tenant, reason; never an amount) and logged: it is both the trail of what this client was not shown and the count for retiring this layer.
      if (legacy.updateRequired === true) {
        let tenantId: string | null = null
        if (typeof b.tenant === "string") { try { tenantId = (await resolveTenant(req.scope, b.tenant))?.id ?? null } catch { tenantId = null } }
        await audit(req.scope, actor, tenantId, "app.legacy_currency_view_refused", "read", { capability, reason: "app_update_required", client_sends_grouped: grouped, client_sends_completeness: false }, { refused: true })
        try { (req.scope.resolve(ContainerRegistrationKeys.LOGGER) as any).info(JSON.stringify({ event: "legacy_currency_view_refused", capability, actor: actor.id, tenant: typeof b.tenant === "string" ? b.tenant : null, client_sends_grouped: grouped })) } catch { /* logging must never change the answer */ }
      }
      if (legacy.updateRequired === true) throw new FouladError("forbidden", "This report needs a newer version of the app", { reason: "app_update_required", legacy_currency_view: true })
      // Marked only where the layer changed the answer (a vendor's sales_30d removed), so its use can be counted.
      const was: any = r.data, now: any = legacy.data
      const changed = Array.isArray(was) ? was.length !== now.length || was.some((v: any, i: number) => v !== now[i]) : was !== now
      if (changed) r.meta = { ...r.meta, legacy_currency_view: true }
      r.data = legacy.data
    }
    res.setHeader("Cache-Control", "no-store")
    if ((r as any).meta?.list_truncated) res.setHeader("X-Sedra-List-Truncated", "true")
    res.status(statusFor(r)).json(r)
  } catch (e) {
    sendError(res, e)
  }
}
