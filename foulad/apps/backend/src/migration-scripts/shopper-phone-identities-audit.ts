import crypto from "crypto"
import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { methodPhoneVerified, isTestPhoneNumber } from "../lib/foulad/customer-auth"

/**
 * DRY RUN (changes nothing): counts existing shopper phone sign-in methods ("sedra_phone") before the verified-phone
 * rule (customerHasVerifiedPhone) is used by checkout. Identities created before Core recorded phone_e164 and
 * phone_verified_at never count as verified; this tells the owner how many there are. Logs aggregates and
 * sha256(customer id) truncated to 12 hex characters only, never numbers or raw ids. Runs once at deploy (migration
 * script); rerun by hand with `npx medusa exec ./src/migration-scripts/shopper-phone-identities-audit.ts`.
 */
export function summarizePhoneIdentities(rows: { customer_id: string | null; user_metadata: any }[]) {
  const h = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 12)
  const out = { total: rows.length, with_number_recorded: 0, verified_in_production: 0, test_or_fictional_numbers: 0, without_record: 0, customers: 0, customer_hashes: [] as string[] }
  const customers = new Set<string>()
  for (const r of rows) {
    const m = r.user_metadata ?? {}
    if (typeof m.phone_e164 === "string") {
      out.with_number_recorded++
      if (m.phone_test_number === true || isTestPhoneNumber(m.phone_e164)) out.test_or_fictional_numbers++
    } else out.without_record++
    if (methodPhoneVerified({ provider: "sedra_phone", user_metadata: m })) out.verified_in_production++
    if (r.customer_id) customers.add(r.customer_id)
  }
  out.customers = customers.size
  out.customer_hashes = [...customers].map(h).sort().slice(0, 50)
  return out
}

export default async function shopperPhoneIdentitiesAudit({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    const { rows } = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
      `select ai.app_metadata->>'customer_id' as customer_id, pi.user_metadata from provider_identity pi
         join auth_identity ai on ai.id = pi.auth_identity_id and ai.deleted_at is null
        where pi.provider = 'sedra_phone' and pi.deleted_at is null`)
    log.info(`[sedra] shopper phone identities audit (dry run, nothing changed): ${JSON.stringify(summarizePhoneIdentities(rows))}`)
  } catch (e: any) {
    log.warn(`[sedra] shopper phone identities audit skipped: ${e?.message ?? e}`)
  }
}
