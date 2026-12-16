import crypto from "crypto"
import { Modules } from "@medusajs/framework/utils"

/**
 * Identities reserved for the automated QA suites (foulad/tools/e2e). Distinct from every other reserved QA identity
 * (qa-sedra-app-* for Sedra-App, qa-sedra-owner-*, the QA reviewer, ...), so a suite's clean-up can never reach a
 * business or credential that another tester or app uses.
 */
export const QA_SUITE_PREFIX = "qa-sedra-suite-"
export const QA_SUITE_EMAIL = /^qa-sedra-suite-[a-z0-9-]{1,50}@example\.com$/
export const isQaSuiteIdentity = (email: unknown) => typeof email === "string" && QA_SUITE_EMAIL.test(email.toLowerCase())

/** Whether the user `userId` (e.g. an API client's created_by) is a QA suite identity. */
export async function isQaSuiteUser(c: any, userId: string | null | undefined) {
  if (!userId) return false
  const [u] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
  return isQaSuiteIdentity(u?.email)
}

/**
 * Tag stored on a credential issued from a QA session (api client scopes.issued_in_qa_session): a hash of the issuing
 * app session id, never the id itself. Lets that same session revoke its own temporary credentials.
 */
export const qaSessionTag = (sessionId: string) => crypto.createHash("sha256").update(`qa-session:${sessionId}`).digest("hex").slice(0, 32)

/**
 * Whether a QA session may revoke this credential on a permanent QA business: (a) a QA suite identity issued it, or
 * (b) this same QA session issued it. Another session of the same identity does not count, so long-lived credentials
 * (e.g. Sedra-App's) stay protected.
 */
export async function qaSessionMayRevoke(c: any, actor: { qaSessionId?: string }, client: { created_by?: string | null; scopes?: any }) {
  const tag = client?.scopes?.issued_in_qa_session
  if (actor.qaSessionId && typeof tag === "string" && tag === qaSessionTag(actor.qaSessionId)) return true
  return isQaSuiteUser(c, client?.created_by)
}
