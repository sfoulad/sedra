import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"

/**
 * Writes only the given top-level keys of a business's settings (and removes `remove`), in one statement. Writers
 * of different keys never revert each other (no read-modify-write of the whole settings object); for example a
 * guest-checkout change can't bring back a stale `vat`. Returns the settings as stored after the write.
 */
export async function writeTenantSettingKeys(c: any, tenantId: string, set: Record<string, unknown>, remove: string[] = []): Promise<Record<string, any>> {
  const patch = Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined))
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `update foulad_tenant
        set settings = ((case when jsonb_typeof(settings) = 'object' then settings else '{}'::jsonb end) || ?::jsonb) - ?::text[],
            updated_at = now()
      where id = ? and deleted_at is null
  returning settings`,
    [JSON.stringify(patch), remove, tenantId]
  )
  if (!rows?.length) throw new FouladError("not_found", "Business not found")
  const s = rows[0].settings
  return (typeof s === "string" ? JSON.parse(s) : s) ?? {}
}
