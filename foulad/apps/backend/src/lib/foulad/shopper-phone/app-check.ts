import jwt from "jsonwebtoken"
import { verifyJwt } from "../app-auth"
import { FouladError } from "../errors"

/**
 * Firebase App Check token from the `X-Firebase-AppCheck` header, verified by Core as Firebase documents for custom
 * backends (https://firebase.google.com/docs/app-check/custom-resource-backend): RS256 signature from
 * https://firebaseappcheck.googleapis.com/v1/jwks, issuer https://firebaseappcheck.googleapis.com/<project number>,
 * audience containing projects/<project number>, not expired; and the subject (the Firebase app id) must be in the
 * allowlist FIREBASE_APP_CHECK_APP_IDS (the web app id and the iOS app id com.sedra.app of the same project,
 * comma-separated). Without an allowlist a token is never accepted (any app registered in the project would pass).
 *
 * Policy (SEDRA_PHONE_APP_CHECK): "required" (default outside local development and tests) refuses a send without a
 * valid token; "optional" verifies a token when one is sent and lets a request without one through. An invalid token
 * is always refused. Core forwards the same token to Identity Toolkit, so Firebase's own App Check enforcement (when
 * the owner turns it on) sees it too.
 */
type Env = Record<string, string | undefined>
export const APP_CHECK_HEADER = "x-firebase-appcheck"
const JWKS = "https://firebaseappcheck.googleapis.com/v1/jwks"
const list = (v?: string) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean)

export function appCheckRequired(env: Env = process.env) {
  const v = String(env.SEDRA_PHONE_APP_CHECK ?? "").trim().toLowerCase()
  if (v === "optional") return false
  if (v === "required") return true
  return env.NODE_ENV === "production"
}

export type AppCheckResult = { verified: boolean; app_id: string | null; token: string | null }
type Verifier = (token: string, jwks: string, opts: any) => Promise<any>
let verifier: Verifier = verifyJwt
/** Tests only. */
export function setAppCheckVerifierForTests(v: Verifier | null) { verifier = v ?? verifyJwt }

/**
 * `opts.exemptWhenAbsent`: the caller has established that a request WITHOUT a token may go through (flow.ts: fictional
 * test number in a QA context). It only relaxes the missing-token case: a token that is sent is always verified.
 */
export async function checkAppCheck(header: string | string[] | undefined, env: Env = process.env, opts: { exemptWhenAbsent?: boolean } = {}): Promise<AppCheckResult> {
  const token = (Array.isArray(header) ? header[0] : header)?.trim() || null
  const required = appCheckRequired(env)
  if (!token) {
    if (required && !opts.exemptWhenAbsent) throw new FouladError("unauthenticated", "This app could not be verified. Update the app or reload the page.", { reason: "app_check_required" })
    return { verified: false, app_id: null, token: null }
  }
  const number = env.FIREBASE_PROJECT_NUMBER
  if (!number || !/^\d{6,20}$/.test(number) || !list(env.FIREBASE_APP_CHECK_APP_IDS).length) {
    if (required) throw new FouladError("unavailable", "Phone sign-in is not configured", { reason: "app_check_not_configured" })
    return { verified: false, app_id: null, token }
  }
  let claims: any
  try {
    // Header checks the documentation lists (the signature check pins RS256).
    const head: any = jwt.decode(token, { complete: true })?.header
    if (head?.typ !== "JWT" || head?.alg !== "RS256") throw new Error("header")
    claims = await verifier(token, JWKS, { issuer: `https://firebaseappcheck.googleapis.com/${number}`, audience: `projects/${number}` })
  } catch {
    throw new FouladError("unauthenticated", "This app could not be verified. Update the app or reload the page.", { reason: "app_check_invalid" })
  }
  const allowed = list(env.FIREBASE_APP_CHECK_APP_IDS)
  const appId = typeof claims?.sub === "string" ? claims.sub : null
  if (!appId || !allowed.includes(appId)) throw new FouladError("unauthenticated", "This app could not be verified. Update the app or reload the page.", { reason: "app_check_invalid" })
  return { verified: true, app_id: appId, token }
}
