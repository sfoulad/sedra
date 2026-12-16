import { z } from "zod"
import { appRoute } from "../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { audit } from "../../../../../../lib/foulad/admin-audit"
import { parseDateParam, taxRegistrationView } from "../../../../../../lib/foulad/tax-registration"
import { taxHistoryEnabled } from "../../../../../../lib/foulad/tax-history"
import { DEFAULT_JURISDICTION, assertRegistrableJurisdiction } from "../../../../../../lib/foulad/tax-jurisdictions"
import { recalcAfterVatChange, setVatRegistration, vatAuditOf, vatReconciliationOf, vatRegistrationOf, vatWindowOf } from "../../../../../../lib/foulad/vat"

/**
 * GET  …/vat — the business's VAT registration { registered, number } (team members; also in GET checkout-settings).
 * POST …/vat { registered: boolean, number?: string | null } — owner (or platform admin) only. Audited.
 *      number: the 15-digit NBR VAT account number (spaces and hyphens ignored).
 *      effective_from / effective_to (optional, YYYY-MM-DD): the dates the registration applies from and (when
 *      registered is false) up to. Expense input VAT is judged by the expense date against these, not by today's state;
 *      a registration without effective_from is not assumed for any date (expense VAT is refused with
 *      vat_effective_from_required). Both answers add needs_effective_from and expenses_to_review (existing expenses with
 *      VAT on dates the registration does not cover; flagged, never changed).
 * Additive (tax-country-aware contracts): jurisdiction (ISO code, default "bh"; only a validated jurisdiction is accepted,
 * else invalid_input reason tax_jurisdiction_not_validated), status (not_registered, scheduled, registered,
 * deregistered), jurisdiction_info (authority, tax system, number rule), standard_rate (today), erp_sync
 * (pending_erp_support while the ledger cannot take dated registrations), and with GET ?date=YYYY-MM-DD as_of
 * { date, registered, reason, standard_rate }. The registration history is GET vat/history (manager); it is appended (atomically, only on a real change) when SEDRA_TAX_REGISTRATION_HISTORY is on (default off), otherwise the read shows the current record. The reads and additive fields are always on: they change no posting input.
 * VAT is added at checkout only for registered businesses; the default is not registered. Orders already placed keep
 * the tax they were placed with.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "viewer")
  assertNotVendorSeat(ctx!.actor, t.id)
  const date = parseDateParam((req.query as any)?.date)
  return { vat: { ...vatRegistrationOf(t), ...vatWindowOf(t), ...(await vatReconciliationOf(req.scope, t)), ...taxRegistrationView(t, { date }) } }
})

export const POST = appRoute(
  { limit: 30, body: z.object({ registered: z.boolean(), number: z.string().max(40).nullable().optional(), effective_from: z.string().max(10).nullable().optional(), effective_to: z.string().max(10).nullable().optional(), jurisdiction: z.string().max(2).optional() }).strict() },
  async (req, b, ctx) => {
    const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
    const jurisdiction = assertRegistrableJurisdiction(b.jurisdiction ?? DEFAULT_JURISDICTION).code
    const r = await setVatRegistration(req.scope, t.id, { ...b, history: taxHistoryEnabled() ? { jurisdiction } : undefined }, `${ctx!.actor.type}:${ctx!.actor.id}`)
    // The audit keeps whether a number was set, never the number (O1).
    await audit(req.scope, ctx!.actor, t.id, "business.vat.set", "sensitive", vatAuditOf(b), { previous: vatAuditOf(r.previous), vat: vatAuditOf(r.vat), jurisdiction, effective_from: r.window.effective_from, effective_to: r.window.effective_to })
    // Open carts priced under the old status are recalculated in the background (not awaited; errors are logged).
    if (r.changed) void recalcAfterVatChange(req.scope, t.id)
    const after = await (req.scope.resolve(require("../../../../../../modules/tenant").TENANT_MODULE) as any).retrieveTenant(t.id)
    return { vat: { ...r.vat, ...r.window, ...(await vatReconciliationOf(req.scope, after)), ...taxRegistrationView(after) } }
  }
)
