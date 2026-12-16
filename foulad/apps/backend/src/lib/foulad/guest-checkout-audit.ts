import { TENANT_MODULE } from "../../modules/tenant"
import { isTestBusiness } from "./test-business"
import { customerAuthV2Mode } from "./customer-auth-v2"

/**
 * Guest checkout audit (read-only transition tool). Guest checkout is prohibited platform-wide (owner decision 2026-12-04, ADR 0019
 * point 2): with customer authentication v2 on, a stored settings.checkout.guest_checkout = true is IGNORED by the server and the
 * business requires sign-in like every other. This lists the production businesses whose stored setting is still true, so the
 * platform admin can see who is affected by the switch and who has to be told (merchant docs: checkout sign-in). While the flag is
 * off those businesses still allow guests (the rollback path), which is why `customer_auth_v2` is reported. The setting cannot be
 * written to true any more; it is never rewritten here. QA and test businesses (handle "qa-" or settings.test_business) are left
 * out. Businesses with no choice follow the platform default and are counted, not listed.
 */
const MAX_ROWS = 10000

export async function guestCheckoutAudit(container: any, now: Date = new Date()) {
  const rows: any[] = await container.resolve(TENANT_MODULE).listTenants({}, { take: MAX_ROWS + 1, select: ["id", "handle", "name", "status", "settings"] })
  // More businesses than one read covers: say so instead of reporting a partial list as complete.
  const truncated = rows.length > MAX_ROWS
  if (truncated) rows.length = MAX_ROWS
  const production = rows.filter((t) => !isTestBusiness(t))
  const explicit = (t: any) => {
    const s = typeof t.settings === "string" ? (() => { try { return JSON.parse(t.settings) } catch { return null } })() : t.settings
    return s?.checkout?.guest_checkout
  }
  const businesses = production
    .filter((t) => explicit(t) === true)
    .map((t) => ({ id: t.id, handle: t.handle, name: t.name, status: t.status }))
    .sort((a, b) => String(a.handle).localeCompare(String(b.handle)))
  return {
    generated_at: now.toISOString(),
    truncated,
    customer_auth_v2: customerAuthV2Mode(),
    /** Production businesses checked (QA and test businesses excluded). */
    checked: production.length,
    count: businesses.length,
    /** Production businesses whose stored setting still says guest_checkout = true: ignored under v2, honoured only while the flag is off. */
    businesses,
    /** Additive: true when the server already ignores those stored settings (flag "1"); false while the flag is off or qa. */
    stored_settings_ignored: customerAuthV2Mode() === "on",
    /** Production businesses that explicitly require sign-in, and those that made no choice (platform default). */
    sign_in_required_explicitly: production.filter((t) => explicit(t) === false).length,
    platform_default: production.filter((t) => typeof explicit(t) !== "boolean").length,
  }
}
