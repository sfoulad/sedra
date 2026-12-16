import { createHash } from "crypto"

/**
 * Registration history helpers (no imports from vat.ts, which uses them): the flag, the deterministic registration id
 * and the SQL that appends one history entry in the SAME statement as the settings.vat write, so the registration and
 * its history change together or not at all.
 */

/** SEDRA_TAX_REGISTRATION_HISTORY: default OFF. Only an explicit 1/true/on/yes turns the history append on. */
export const TAX_HISTORY_ENV = "SEDRA_TAX_REGISTRATION_HISTORY"
export const taxHistoryEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|true|on|yes)$/i.test(String(env[TAX_HISTORY_ENV] ?? "").trim())

/** Stable id of a business's registration in one jurisdiction (the same for every entry of its history). */
export const registrationIdOf = (tenantId: string, jurisdiction: string): string => `txr_${createHash("sha256").update(`${tenantId}:${String(jurisdiction).toLowerCase()}`).digest("hex").slice(0, 16)}`

export type HistoryInput = { jurisdiction: string; registered: boolean; number: string | null; effective_from: string | null; effective_to: string | null; recorded_by: string }

/**
 * The update that writes settings.vat and appends the history entry. Each entry gets `version` (1, 2, ... computed
 * inside the statement, so concurrent writers never share one) and `sedra_event_id` = `<registration_id>:v<version>`
 * (also its `id`), deterministic and never random. Params: [vat json, entry json, registration id, tenant id].
 */
export function vatWithHistoryStatement(tenantId: string, vatJson: string, e: HistoryInput) {
  const B = `(case when jsonb_typeof(settings) = 'object' then settings else '{}'::jsonb end)`
  const H = `coalesce(case when jsonb_typeof(${B}->'vat_history') = 'array' then ${B}->'vat_history' end, '[]'::jsonb)`
  const V = `(jsonb_array_length(${H}) + 1)`
  const registration_id = registrationIdOf(tenantId, e.jurisdiction)
  const entry = JSON.stringify({ registration_id, jurisdiction: e.jurisdiction, registered: e.registered, number: e.number, effective_from: e.effective_from, effective_to: e.effective_to, recorded_at: new Date().toISOString(), recorded_by: e.recorded_by })
  const sql = `update foulad_tenant
        set settings = jsonb_set(jsonb_set(${B}, '{vat}', ?::jsonb, true), '{vat_history}',
              ${H} || (?::jsonb || jsonb_build_object('version', ${V}, 'sedra_event_id', ?::text || ':v' || ${V}::text, 'id', ?::text || ':v' || ${V}::text)), true),
            updated_at = now()
      where id = ? and deleted_at is null
  returning id`
  return { sql, params: [vatJson, entry, registration_id, registration_id, tenantId] }
}
