import crypto from "crypto"
import { isLocalDevelopment } from "./runtime-env"

/**
 * Test credentials for the automated suites. There are two, and they never share a value:
 *
 * - The DEVELOPMENT secret (FOULAD_DEV_AUTH_SECRET) works only in a positively identified local development or test
 *   process (runtime-env.ts). In production it is ignored, whether or not it is set.
 * - The QA secret is for production acceptance. Production stores only its SHA-256
 *   (SEDRA_QA_AUTH_SECRET_SHA256, 64 hex characters); the secret itself lives only in the GitHub environment
 *   `production-qa`. Everything obtained with it is always restricted, whatever NODE_ENV says: reserved test
 *   identities only, sessions confined to test businesses, never a platform administrator, fictional phone
 *   numbers only, and every QA session is recorded in the audit log.
 *
 * The QA secret is accepted only by the QA test-credential paths: developer-style sign-in (POST
 * /sedra/app/auth/dev and the dev identity link), returned one-time codes for reserved test emails, and developer
 * phone verification of fictional numbers. It never unlocks diagnostics or any other route.
 */
type Env = Record<string, string | undefined>
export type TestCredential = "dev" | "qa"

/** QA Apple/Google sign-in identities live in their own provider namespace (customer-auth.ts signInWithProviderTokenQa). Dependency-free on purpose. */
export const QA_OAUTH_PROVIDER = { apple: "sedra_qa_apple", google: "sedra_qa_google" } as const
export const isQaOAuthProvider = (p: unknown) => p === QA_OAUTH_PROVIDER.apple || p === QA_OAUTH_PROVIDER.google

export const QA_HASH_VAR = "SEDRA_QA_AUTH_SECRET_SHA256"
const MIN_SECRET = 32
const MAX_SECRET = 512

const qaHash = (env: Env) => {
  const h = String(env[QA_HASH_VAR] ?? "").trim().toLowerCase()
  return /^[0-9a-f]{64}$/.test(h) ? Buffer.from(h, "hex") : null
}

/** The development secret is configured and usable (local development or tests only). */
export const devSecretConfigured = (env: Env = process.env) =>
  isLocalDevelopment(env) && String(env.FOULAD_DEV_AUTH_SECRET ?? "").length >= MIN_SECRET

/** A valid QA secret hash is configured (any runtime). */
export const qaSecretConfigured = (env: Env = process.env) => qaHash(env) !== null

/** Any test credential can be presented here (decides between 404 and 401 on the test routes). */
export const testCredentialsEnabled = (env: Env = process.env) => devSecretConfigured(env) || qaSecretConfigured(env)

/** Development secret, constant-time; always false outside local development. */
export function devSecretMatches(secret: unknown, env: Env = process.env) {
  if (!devSecretConfigured(env)) return false
  const a = Buffer.from(String(secret ?? "")), b = Buffer.from(String(env.FOULAD_DEV_AUTH_SECRET))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/** QA secret: SHA-256 of the presented value compared in constant time with the configured hash. */
export function qaSecretMatches(secret: unknown, env: Env = process.env) {
  const expected = qaHash(env)
  if (!expected || typeof secret !== "string" || secret.length < MIN_SECRET || secret.length > MAX_SECRET) return false
  return crypto.timingSafeEqual(crypto.createHash("sha256").update(secret).digest(), expected)
}

/** Which test credential `secret` is, if any. The development secret wins locally; production only knows QA. */
export function testCredential(secret: unknown, env: Env = process.env): TestCredential | null {
  if (devSecretMatches(secret, env)) return "dev"
  if (qaSecretMatches(secret, env)) return "qa"
  return null
}

/** Session provider recorded for a QA sign-in; such sessions are confined on every request. */
export const QA_SESSION_PROVIDER = "qa"

/** Customer metadata flag set when a shopper signs in with a QA-obtained code; such shoppers buy only from test businesses. */
export const QA_CUSTOMER_FLAG = "sedra_qa_identity"
