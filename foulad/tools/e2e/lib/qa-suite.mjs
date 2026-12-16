/**
 * Identities and clean-up scope for the production QA suites (onboarding-checklist-production.mjs,
 * onboarding-qa-production.mjs).
 *
 * - Every identity a suite creates or signs in as owner uses the reserved prefix qa-sedra-suite-, distinct from all
 *   other reserved QA identities (qa-sedra-app-* for Sedra-App, qa-sedra-owner-*, the QA reviewer). The backend's
 *   /qa/cleanup suspends only businesses created by this prefix (lib/foulad/onboarding/qa.ts).
 * - A run records the exact business ids it created, as it creates them, and its clean-up lists only those. There is
 *   no "all QA businesses" clean-up: with nothing recorded, nothing is suspended.
 */
export const QA_SUITE_PREFIX = "qa-sedra-suite-"
export const QA_SUITE_EMAIL = /^qa-sedra-suite-[a-z0-9-]{1,50}@example\.com$/

/** A reserved suite identity, e.g. suiteEmail("checklist", run) -> qa-sedra-suite-checklist-<run>@example.com. */
export function suiteEmail(...parts) {
  const e = `${QA_SUITE_PREFIX}${parts.filter(Boolean).join("-")}@example.com`.toLowerCase()
  if (!QA_SUITE_EMAIL.test(e)) throw new Error(`not a QA suite identity: ${e}`)
  return e
}

/** What this run created. record() as each business is provisioned; cleanupBody() only ever lists those. */
export function runRecord() {
  const tenantIds = []
  const emails = new Set()
  return {
    tenantIds,
    identity(email) { if (!QA_SUITE_EMAIL.test(email)) throw new Error(`not a QA suite identity: ${email}`); emails.add(email); return email },
    record(business) {
      const id = business?.tenant_id
      if (typeof id !== "string" || !id) throw new Error("record(): a provisioned business has no tenant_id")
      if (!tenantIds.includes(id)) tenantIds.push(id)
      return business
    },
    /** Body for POST /sedra/app/qa/cleanup, or null when this run created nothing (then no call is made). */
    cleanupBody(dry_run = false) {
      if (!tenantIds.length && !emails.size) return null
      return { dry_run, tenant_ids: [...tenantIds], emails: [...emails] }
    },
  }
}
