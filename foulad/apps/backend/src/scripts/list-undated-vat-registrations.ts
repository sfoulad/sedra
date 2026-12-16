import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * READ ONLY. Lists businesses whose VAT registration has no effective_from (recorded before dates existed). Sales treat
 * them as registered from the beginning; expenses treat the start as unknown. The proposal (an explicit, per-business,
 * merchant-confirmed move to a dated registration; never a silent change) is in docs/contracts/tax-registration.md.
 * Prints business id, handle, whether an end date exists and when the record was last updated: never the VAT number.
 * Run: npx medusa exec ./src/scripts/list-undated-vat-registrations.ts
 */
export default async function ({ container }: { container: any }) {
  const { rows } = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select id, handle, (settings->'vat'->>'effective_to') is not null as has_end_date, settings->'vat'->>'updated_at' as updated_at
       from foulad_tenant
      where deleted_at is null and jsonb_typeof(settings->'vat') = 'object'
        and ((settings->'vat'->>'registered') = 'true' or (settings->'vat'->>'effective_to') is not null)
        and coalesce(settings->'vat'->>'effective_from', '') = ''
      order by updated_at nulls first, id`
  )
  console.log(`undated VAT registrations: ${rows.length}`)
  for (const r of rows) console.log(`${r.id}\t${r.handle}\tend_date=${r.has_end_date}\tupdated_at=${r.updated_at ?? "unknown"}`)
}
