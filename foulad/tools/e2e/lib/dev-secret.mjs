/**
 * The developer sign-in secret for the suites.
 *
 * The backend reads FOULAD_DEV_AUTH_SECRET; the suites read DEV_AUTH_SECRET (the same value under the name production QA
 * also uses). Against a LOCAL backend a suite may therefore start from either name, so running from the same environment
 * that started the backend just works. DEV_AUTH_SECRET always wins. The fallback is never used for a non-local target:
 * a local development secret is never sent to a remote server.
 *
 * With no secret, JSON.stringify drops the field and the backend answers 400 "Invalid request" (not 401), which hides the
 * cause; this fails early with the actual reason instead. Values are never printed.
 */
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/

export function devSecret(base, env = process.env) {
  const explicit = env.DEV_AUTH_SECRET
  if (explicit) return explicit
  if (LOCAL.test(String(base ?? "")) && env.FOULAD_DEV_AUTH_SECRET) return env.FOULAD_DEV_AUTH_SECRET
  throw new Error("No developer sign-in secret: set DEV_AUTH_SECRET (against a local backend FOULAD_DEV_AUTH_SECRET is used when it is set). See foulad/docs/release-and-qa-runbook.md, section Local QA from a clean database.")
}

/** Explains a rejected developer sign-in without echoing any secret. */
export function signInHint(status, json) {
  if (status === 401 && /Invalid developer secret/i.test(json?.error?.message ?? "")) {
    return "The secret differs from the one the running backend loaded (FOULAD_DEV_AUTH_SECRET at its start). Start the backend and run the suite from the same environment; an exported FOULAD_DEV_AUTH_SECRET overrides the default written in /root/.config/sedra/dev.env."
  }
  if (status === 404) return "Developer sign-in is off on this server: it needs FOULAD_DEV_AUTH_SECRET (32+ characters) and a local development runtime (NODE_ENV=development, no RAILWAY_* variables)."
  if (status === 403 && json?.error?.details?.reason === "test_accounts_only") return "Developer sign-in accepts reserved test addresses only on this server."
  return ""
}
