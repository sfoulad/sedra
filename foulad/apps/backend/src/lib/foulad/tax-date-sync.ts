import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { businessDateOf } from "./tax-decision"
import { recalcAfterVatChange } from "./vat"

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/**
 * A registration changes what VAT is charged on its effective dates, not when it is recorded: on the day a registration
 * starts (effective_from = today) or the day after it ends (effective_to = yesterday) the ledger's profile and the
 * business's open carts must follow the decision (tax-decision.ts). Runs daily just after midnight Asia/Bahrain. Only
 * businesses with such a date today are touched; the profile hook is the existing best-effort one (a business without a
 * ledger is skipped by it), and nothing is sent to a ledger that is not active. Returns the count of businesses handled.
 */
export async function syncTaxDateFlips(c: any, now: Date = new Date()): Promise<{ businesses: number }> {
  const today = businessDateOf({}, now)
  const yesterday = addDays(today, -1)
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select id from foulad_tenant
      where deleted_at is null and jsonb_typeof(settings) = 'object' and jsonb_typeof(settings->'vat') = 'object'
        and (settings->'vat'->>'effective_from' = ? or settings->'vat'->>'effective_to' = ?)`,
    [today, yesterday]
  )
  for (const r of rows as any[]) {
    await require("./erp/hooks").afterMerchantDetailsChanged(c, r.id, "profile_updated")
    await recalcAfterVatChange(c, r.id)
  }
  return { businesses: rows.length }
}
