import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"

/**
 * The country the phone field opens on for a business (D15: "international numbers defaulting to the merchant's
 * country"). Server-side, from the business (never from the client):
 *  1. `settings.country`, an ISO 3166-1 alpha-2 code a platform admin or the owner sets on the business;
 *  2. the country of its verified legal identity (`foulad_business_profile.verified_identity.country_code`);
 *  3. its time zone (Asia/Bahrain -> BH), then its default currency (bhd -> BH).
 * Null when none says; the caller then falls back to the storefront region, the locale, Bahrain.
 */
const ZONE: Record<string, string> = { "Asia/Bahrain": "BH", "Asia/Riyadh": "SA", "Asia/Dubai": "AE", "Asia/Kuwait": "KW", "Asia/Qatar": "QA", "Asia/Muscat": "OM" }
const CURRENCY: Record<string, string> = { bhd: "BH", sar: "SA", aed: "AE", kwd: "KW", qar: "QA", omr: "OM" }
const iso = (v: unknown) => (typeof v === "string" && /^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : null)

export async function merchantCountryOf(c: any, tenantId: string | null): Promise<string | null> {
  if (!tenantId) return null
  try {
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
    const s = typeof t?.settings === "string" ? JSON.parse(t.settings) : t?.settings
    const own = iso(s?.country)
    if (own) return own
    try {
      const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select verified_identity->>'country_code' as cc from foulad_business_profile where tenant_id = ? and deleted_at is null limit 1`, [tenantId])
      const v = iso((rows as any[])[0]?.cc)
      if (v) return v
    } catch { /* no profile table in this process */ }
    return ZONE[String(t?.timezone ?? "")] ?? CURRENCY[String(t?.default_currency_code ?? "").toLowerCase()] ?? null
  } catch { return null }
}
