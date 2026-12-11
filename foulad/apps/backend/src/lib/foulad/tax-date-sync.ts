import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { decideVatNow } from "./tax-decision"
import { recalcAfterVatChange, vatRegistrationOf } from "./vat"

/** Stable tag for alerting (counts and business ids only, never numbers). */
export const TAX_DATE_SYNC_FAILED = "[sedra] tax_date_sync_failed"

/**
 * A registration changes what VAT is charged on its effective dates, not when it is recorded, so the ledger's profile and
 * the business's open carts must follow the decision (tax-decision.ts). Runs hourly (tenants have their own timezone) and
 * RECONCILES instead of matching a date: for every business with a recorded registration it compares the decision now
 * with the decision last synced (`settings.vat_synced`, written only after a successful sync; absent = what the recorded
 * flag said, i.e. what the ledger was last sent before this job existed), and acts on a mismatch. A missed or failed run is
 * therefore recovered by the next one. One business failing never stops the others; failures are logged under
 * TAX_DATE_SYNC_FAILED and make the run fail (the job heartbeat reports it). Uses the existing best-effort profile hook
 * (a business without an active ledger is skipped by it); nothing is sent for a business whose decision did not change.
 */
export async function syncTaxDateFlips(c: any, now: Date = new Date()): Promise<{ businesses: number; changed: number; failed: number }> {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(`select id, timezone, settings from foulad_tenant where deleted_at is null and jsonb_typeof(settings) = 'object' and jsonb_typeof(settings->'vat') = 'object'`)
  let changed = 0
  let failed = 0
  for (const t of rows as any[]) {
    try {
      const settings = typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings
      const decided = decideVatNow({ ...t, settings }, now).registered === true
      const synced = typeof settings?.vat_synced?.registered === "boolean" ? settings.vat_synced.registered : vatRegistrationOf({ settings }).registered
      if (decided === synced && settings?.vat_synced) continue
      if (decided !== synced) {
        await require("./erp/hooks").afterMerchantDetailsChanged(c, t.id, "profile_updated")
        await recalcAfterVatChange(c, t.id)
        changed++
      }
      await pg.raw(`update foulad_tenant set settings = jsonb_set(settings, '{vat_synced}', ?::jsonb, true) where id = ? and deleted_at is null`, [JSON.stringify({ registered: decided, synced_at: now.toISOString() }), t.id])
    } catch (e: any) {
      failed++
      try {
        c.resolve(ContainerRegistrationKeys.LOGGER)?.error?.(`${TAX_DATE_SYNC_FAILED} business=${t.id}: ${String(e?.code ?? e?.name ?? "Error")}`)
      } catch {}
    }
  }
  if (failed) {
    try {
      c.resolve(ContainerRegistrationKeys.LOGGER)?.error?.(`${TAX_DATE_SYNC_FAILED} failed=${failed} of=${rows.length}`)
    } catch {}
  }
  return { businesses: rows.length, changed, failed }
}
