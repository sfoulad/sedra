import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import { sendError } from "../../../../lib/foulad/http"
import { storeTenant } from "../_tenant"
import { isSedraMarketplace } from "../../../../lib/foulad/architecture"
import { isTestBusiness } from "../../../../lib/foulad/test-business"
import { websiteUrl } from "../../../../lib/foulad/website-address"
import { storefrontCacheVersion, tenantRateLimit, withExtras } from "../../../../lib/foulad/storefront-cache-version"
import { FouladError } from "../../../../lib/foulad/errors"
import { checkoutPolicy } from "../../../../lib/foulad/checkout-policy"
import { chargesVat, vatRegistrationOf } from "../../../../lib/foulad/vat"

/** GET /store/foulad/tenant — public storefront configuration (explicit allow-list of fields). */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    // `?stamp=1` asks for the catalog stamp (cache_version). Without it the read is cheap: no per-IP limit (shoppers share NAT
    // addresses), only a high per-publishable-key ceiling. See tenantRateLimit.
    const wantStamp = (req.query as any)?.stamp === "1"
    const limited = tenantRateLimit(req as any, process.env, undefined, { stamp: wantStamp })
    if (limited) { res.setHeader("Retry-After", String(limited.retryAfterS)); throw new FouladError("rate_limited", "Too many requests") }
    const { tenant: t, salesChannelIds } = await storeTenant(req)
    const [[region], stamp, url] = await Promise.all([
      (req.scope as any).resolve(Modules.REGION).listRegions({ currency_code: t.default_currency_code }, { take: 1 }),
      wantStamp ? storefrontCacheVersion(req.scope, t, salesChannelIds) : Promise.resolve(null),
      websiteUrl(req.scope, t.id, t),
    ])
    res.setHeader("Cache-Control", "private, max-age=60")
    // Targeted at the Sedra storefront edge cache, whose keys carry the publishable key (Vary); generic shared caches stay excluded by `private`.
    res.setHeader("Sedra-Edge-Cache-Control", "max-age=60")
    res.setHeader("Vary", "x-publishable-api-key")
    res.json({
      tenant: {
        handle: t.handle,
        name: t.name,
        name_ar: t.settings?.name_ar ?? null,
        demo_data: t.settings?.demo_data !== false,
        // Additive (2026-12-02): the digits Arabic pages use. Western (latin, 0-9) is the default; "arab" is the business's option.
        numerals: t.settings?.numerals === "arab" ? "arab" : "latin",
        is_sedra_marketplace: isSedraMarketplace(t),
        is_test_business: isTestBusiness(t),
        default_locale: t.default_locale,
        supported_locales: t.supported_locales?.locales ?? ["en"],
        currency_code: t.default_currency_code,
        timezone: t.timezone,
        region_id: region?.id ?? null,
        theme: t.theme ?? {},
        content: t.content ?? {},
        // Additive: canonical public website URL (primary custom domain, else https://sedra.one/<address>).
        website_url: url,
        // Additive: this business's checkout authentication policy (enforced by Core either way). Guest checkout is prohibited platform-wide (owner 2026-12-04):
        // with customer authentication v2 guest_checkout is false and policy is "sign_in_required" for every business. A marketplace cart
        // follows its strictest business: read GET /store/sedra/carts/:id/checkout-policy before checkout. Public fields only.
        checkout: (({ guest_checkout, sign_in_required, sign_in_available, sign_in_methods, policy, guest_checkout_prohibited }) => ({ guest_checkout, sign_in_required, sign_in_available, sign_in_methods, policy, guest_checkout_prohibited }))(checkoutPolicy(t)),
        // Additive: whether this business has recorded a VAT registration, and whether its own lines are charged VAT
        // now (charges_vat: registered once the Bahrain region uses the Sedra VAT provider, every business before).
        // Show a VAT line only when tax_total > 0.
        vat_registered: vatRegistrationOf(t).registered,
        charges_vat: await chargesVat(req.scope, t),
        // Additive: changes whenever the catalog, prices, stock, categories, website or settings change. Only computed when the
        // caller sends `?stamp=1`; null otherwise (and when unknown). The storefront Worker does not read it (its keys use the
        // live gate's versions), so it never asks. The public website URL is part of it, so a primary-domain change gives new keys.
        cache_version: withExtras(stamp, [url]),
      },
    })
  } catch (e) {
    sendError(res, e)
  }
}
