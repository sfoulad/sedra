import { z } from "zod"
import { appRoute } from "../../../../_route"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { resolveTenant } from "../../../../../../../lib/foulad/pipeline"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { purgeDemoData, conversionRefusal } from "../../../../../../../lib/foulad/demo-purge"
import { TENANT_MODULE } from "../../../../../../../modules/tenant"
import { writeTenantSettingKeys } from "../../../../../../../lib/foulad/tenant-settings"

const Body = z.object({
  confirm_handle: z.string(),
  dry_run: z.boolean().default(true),
  profile: z.object({
    name: z.string().min(1).max(120),
    default_locale: z.enum(["en", "ar"]),
    supported_locales: z.array(z.enum(["en", "ar"])).min(1),
    currency_code: z.string().regex(/^[a-z]{3}$/),
    timezone: z.string().min(3).max(60),
    industry: z.string().max(60).nullable().optional(),
  }).strict(),
}).strict()

/**
 * POST /sedra/app/admin/tenants/:id/convert-to-merchant — turn a demonstration business into a real merchant
 * (platform admins). Refused (409 `already_a_merchant`, `has_accounting_ledger`) for a business that is not demo data or has a ledger. Removes demo and test data (see demo-purge), clears demo storefront texts and demo
 * hostnames, sets the business profile, and leaves only the products module enabled. Default is a dry run;
 * confirm_handle must equal the business handle. Owners are invited separately. Audited.
 */
export const POST = appRoute({ superAdmin: true, limit: 5, body: Body }, async (req, b, ctx) => {
  const t = await resolveTenant(req.scope, req.params.id)
  if (!t) throw new FouladError("not_found", "Business not found")
  if (b.confirm_handle !== t.handle) throw new FouladError("invalid_input", "confirm_handle must equal the business handle")
  if (t.mode !== "single") throw new FouladError("conflict", "Only single-brand businesses can be converted", { reason: "marketplace" })
  const refusal = conversionRefusal(t as any, await require("../../../../../../../lib/foulad/erp/business").erpBusinessOf(req.scope, t.id))
  if (refusal) throw new FouladError("conflict", refusal === "already_a_merchant" ? "This business is already a real merchant; its data is never purged by a conversion" : "This business has an accounting ledger; its data is never purged by a conversion", { reason: refusal })
  const r = await purgeDemoData(req.scope, t.id, { dryRun: b.dry_run })
  if (!b.dry_run) {
    const p = b.profile
    // Only the keys this conversion changes are written (never a stale copy of other keys such as vat).
    await writeTenantSettingKeys(req.scope, t.id, { demo_data: false, converted_to_merchant_at: new Date().toISOString() }, ["accepting_vendors", "demo"])
    await (req.scope as any).resolve(TENANT_MODULE).updateTenants({
      id: t.id, name: p.name, default_locale: p.default_locale, supported_locales: { locales: p.supported_locales },
      default_currency_code: p.currency_code, timezone: p.timezone, industry: p.industry ?? null,
      domains: { hosts: [] }, content: null,
    })
    // A converted business is a live merchant: its ledger is requested at once when eligible (idempotent, best effort).
    await require("../../../../../../../lib/foulad/erp/hooks").afterMerchantDetailsChanged(req.scope, t.id, "profile_updated")
  }
  await audit(req.scope, ctx!.actor, t.id, "admin.tenants.convert_to_merchant", "sensitive", { dry_run: b.dry_run, profile: b.profile }, r)
  return { tenant_id: t.id, handle: t.handle, ...r }
})
