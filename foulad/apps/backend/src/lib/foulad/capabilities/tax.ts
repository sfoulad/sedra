import { z } from "zod"
import { defineCapability } from "../registry"
import { TENANT_MODULE } from "../../../modules/tenant"
import { listJurisdictions } from "../tax-jurisdictions"
import { parseDateParam, registrationHistoryOf, taxRegistrationView } from "../tax-registration"
import { vatRegistrationOf, vatWindowOf } from "../vat"

/**
 * Tax and compliance reads (roadmap-tax.md TXR-10, TXR-11, TXR-12). Read only: recording a VAT registration stays an
 * owner action in the Sedra app (mcp-coverage EX.vat). Nothing here changes checkout, expenses or what is sent to ERP.
 */
defineCapability({
  name: "tax.registration.get",
  title: "VAT registration, status and rate on a date",
  description: "The business's VAT registration (registered, number, effective_from, effective_to), its status (not_registered, scheduled, registered, deregistered), the tax jurisdiction with its authority and number rule, today's standard rate, the registration history (who recorded which change and when) and whether the dates reach the accounting ledger (erp_sync). With date (YYYY-MM-DD) it also answers whether the business was registered on that date and which standard rate applied (as_of); a date before the first rate on record has no rate. The number rule is a format check, not verification by the authority.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true,
  input: z.object({ date: z.string().max(10).optional() }).strict(),
  handler: async (ctx, i) => {
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    const date = parseDateParam(i.date)
    return { registration: { ...vatRegistrationOf(t), ...vatWindowOf(t), ...taxRegistrationView(t, { date }) }, history: registrationHistoryOf(t) }
  },
})

defineCapability({
  name: "tax.jurisdictions.list",
  title: "Supported tax jurisdictions",
  description: "The tax jurisdictions Sedra supports, each with its tax authority, tax system, currency and registration-number rule. Only validated jurisdictions accept a registration; Bahrain is the only one today.",
  action: "read", scope: "platform:read", minRole: "viewer", tenantScoped: false,
  input: z.object({}).strict(),
  handler: async () => ({ jurisdictions: listJurisdictions() }),
})
