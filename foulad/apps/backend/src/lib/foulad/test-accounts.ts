import { isProductionRuntime } from "./runtime-env"

/**
 * Test accounts used by the automated suites.
 *
 * Developer sign-in (POST /sedra/app/auth/dev) exists for simulators and automated tests. In production it is
 * restricted so a leaked developer secret can never reach a real person's account or real business data:
 * - it accepts only reserved test addresses (RFC 2606/6761: *.test, *.example, *.localhost,
 *   example.com/net/org). Never *.invalid: real accounts without a shared email use @users.sedra.invalid;
 * - its sessions are never platform administrators;
 * - its sessions see only test businesses (see test-business.ts).
 * Local and CI environments keep the unrestricted behaviour.
 */
/** Fail-closed production check (see runtime-env.ts): Railway deployments count as production whatever NODE_ENV says. */
export const isProduction = () => isProductionRuntime()

const RESERVED = /@(?:[a-z0-9-]+\.)*(?:test|example|localhost|example\.com|example\.net|example\.org)$/

/** Seeded development domains that existed before the restriction; used only to clean them up. */
const LEGACY_SEED = /@(?:[a-z0-9-]+\.)*(?:foulad-os\.dev|foulad-os\.local|demo)$/

export function isTestEmail(email?: string | null) {
  return !!email && RESERVED.test(String(email).trim().toLowerCase())
}

/**
 * SQL predicate (Postgres) true for reserved test addresses, the same set as isTestEmail(); `column` is a trusted
 * column reference (never user input). Used to keep QA identities out of platform directories and statistics.
 */
export function testEmailSql(column: string) {
  return `(lower(trim(coalesce(${column}, ''))) ~ '@([a-z0-9-]+\\.)*(test|example|localhost|example\\.com|example\\.net|example\\.org)$')`
}

export function isSeedEmail(email?: string | null) {
  return isTestEmail(email) || (!!email && LEGACY_SEED.test(String(email).trim().toLowerCase()))
}

/** True when a developer session must be confined to test accounts and test businesses. */
export const devSessionsRestricted = () => isProduction()
