import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * Sets ONE top-level key of an order's metadata with a single `jsonb_set` UPDATE (same pattern as
 * account-center.ts requestOnOrder). Every other key is left exactly as it is in the database at write time, so
 * concurrent writers of different keys (internal note, cancel reason, delivery snapshot, building contribution,
 * preparation steps) can never wipe each other, unlike read-whole-metadata-then-write-back.
 *
 * `onlyIfAbsent`: write only while the key is missing (once-only snapshots). Returns whether a row was updated.
 */
const KEY = /^[a-z][a-z0-9_]{0,63}$/

export async function setOrderMetadataKey(c: any, orderId: string, key: string, value: unknown, opts: { onlyIfAbsent?: boolean } = {}): Promise<boolean> {
  if (!KEY.test(key)) throw new Error(`Invalid order metadata key "${key}"`)
  const M = `(case when jsonb_typeof(metadata) = 'object' then metadata else '{}'::jsonb end)`
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `update "order" set metadata = jsonb_set(${M}, array[?]::text[], ?::jsonb, true), updated_at = now()
      where id = ? and deleted_at is null${opts.onlyIfAbsent ? ` and (${M}->?) is null` : ""}
      returning id`,
    [key, JSON.stringify(value === undefined ? null : value), orderId, ...(opts.onlyIfAbsent ? [key] : [])])
  return rows.length > 0
}
