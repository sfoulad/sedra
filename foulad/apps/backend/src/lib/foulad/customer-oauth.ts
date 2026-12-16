import crypto from "crypto"
import { Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { issueCompletionCode, linkIdentToCustomer, signInWithProviderToken, signInWithProviderTokenQa, verifyCustomerIdent, withLinkAudit, type Ident } from "./customer-auth"
import { customerAuthV2Mode, inQaContext } from "./customer-auth-v2"
import { customerAuthStatus } from "./customer-auth-status"
import { nonceCommitment } from "./app-auth"
import { requireStrongRecentSignIn } from "./step-up"

/**
 * Web sign-in with Apple and Google for shoppers, by redirect (no scripts on store pages):
 * sedra.one/account → /sedra/customer/auth/{provider}/start → provider → /sedra/customer/auth/{provider}/callback
 * → sedra.one/account/signin/complete?code=… (one-time, 2 minutes) → the account page exchanges it for a token.
 * Needs, per provider (set in Railway, not in code):
 *   Google: CUSTOMER_GOOGLE_CLIENT_ID (also listed in GOOGLE_AUDIENCES), CUSTOMER_GOOGLE_CLIENT_SECRET.
 *   Apple: CUSTOMER_APPLE_SERVICES_ID (also in APPLE_AUDIENCES), APPLE_TEAM_ID, CUSTOMER_APPLE_KEY_ID, CUSTOMER_APPLE_PRIVATE_KEY (p8).
 */
type C = any
const API = () => (process.env.SEDRA_PUBLIC_API_URL || "https://api.sedra.one").replace(/\/$/, "")
const ACCOUNT = () => (process.env.SEDRA_ACCOUNT_URL || "https://sedra.one/account").replace(/\/$/, "")
const b64u = (b: Buffer) => b.toString("base64url")
const states = new Map<string, { provider: string; return_to: string | null; nonce: string; qa?: true; exp: number }>()

async function saveState(c: C, s: any) {
  const id = b64u(crypto.randomBytes(24))
  try { await c.resolve(Modules.CACHE).set(`sedra:cust:oauth:${id}`, s, 600) } catch { states.set(id, { ...s, exp: Date.now() + 600_000 }) }
  return id
}
async function takeState(c: C, id: string) {
  try { const v = await c.resolve(Modules.CACHE).get(`sedra:cust:oauth:${id}`); if (v) { await c.resolve(Modules.CACHE).invalidate(`sedra:cust:oauth:${id}`); return v } } catch {}
  const v = states.get(id); states.delete(id)
  return v && v.exp > Date.now() ? v : null
}
const safeReturn = (r?: string | null) => (r && /^https:\/\/([a-z0-9-]+\.)*sedra\.one(\/[^\s]*)?$/.test(r) ? r : null)

/** Link mode: the signed-in shopper adding this provider, and the hash of the browser binding the account page set. */
type LinkIntent = { customer_id: string; binding_hash: string }

export async function startOAuth(c: C, provider: "apple" | "google", returnTo?: string | null, link?: LinkIntent) {
  // Accepted once configured (customer-auth-status.ts `available`), so QA can validate before the owner's production
  // switch; shoppers are offered the button only when it is production, or in a QA context in qa mode (customerProviders).
  if (!customerAuthStatus()[provider].available) throw new FouladError("conflict", `${provider === "apple" ? "Sign in with Apple" : "Google sign-in"} is not available yet`, { reason: "provider_not_configured" })
  const nonce = b64u(crypto.randomBytes(16))
  // QA marker (D15 qa mode): set here, server-side, only when THIS request is in a QA context (a test business's key or a
  // valid signed QA link, established by qaContextMiddleware; never a query parameter or body field). The provider's
  // callback has no QA context of its own, so it reads the marker back from the state (single use, 10 minutes).
  const qa = !link && customerAuthV2Mode() === "qa" && inQaContext()
  const state = await saveState(c, { provider, return_to: link ? null : safeReturn(returnTo), nonce, ...(link ? { link } : {}), ...(qa ? { qa: true } : {}) })
  const redirect = `${API()}/sedra/customer/auth/${provider}/callback`
  if (provider === "google") {
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth")
    // Google receives the commitment (SHA-256 hex) and Core verifies the token against the raw nonce kept in the state,
    // exactly as for Apple: the storefront client is a web audience (see googleWebAudiences in app-auth.ts).
    Object.entries({ client_id: process.env.CUSTOMER_GOOGLE_CLIENT_ID!, redirect_uri: redirect, response_type: "code", scope: "openid email profile", state, nonce: nonceCommitment(nonce), prompt: "select_account" }).forEach(([k, v]) => u.searchParams.set(k, v))
    return u.toString()
  }
  const u = new URL("https://appleid.apple.com/auth/authorize")
  Object.entries({ client_id: process.env.CUSTOMER_APPLE_SERVICES_ID!, redirect_uri: redirect, response_type: "code id_token", response_mode: "form_post", scope: "name email", state, nonce: nonceCommitment(nonce) }).forEach(([k, v]) => u.searchParams.set(k, v))
  return u.toString()
}

function appleClientSecret() {
  const header = b64u(Buffer.from(JSON.stringify({ alg: "ES256", kid: process.env.CUSTOMER_APPLE_KEY_ID })))
  const now = Math.floor(Date.now() / 1000)
  const payload = b64u(Buffer.from(JSON.stringify({ iss: process.env.APPLE_TEAM_ID, iat: now, exp: now + 300, aud: "https://appleid.apple.com", sub: process.env.CUSTOMER_APPLE_SERVICES_ID })))
  const sig = crypto.sign("sha256", Buffer.from(`${header}.${payload}`), { key: String(process.env.CUSTOMER_APPLE_PRIVATE_KEY).replace(/\\n/g, "\n"), dsaEncoding: "ieee-p1363" })
  return `${header}.${payload}.${b64u(sig)}`
}

/** Handles the provider's return; responds with the URL to send the browser to (the account page with a one-time code). */
export async function finishOAuth(c: C, provider: "apple" | "google", p: { code?: string; state?: string; id_token?: string; user?: string; error?: string }) {
  const fail = (reason: string) => `${ACCOUNT()}/signin?error=${encodeURIComponent(reason)}`
  if (p.error || !p.state || !p.code) return fail(p.error ?? "cancelled")
  const st = await takeState(c, p.state)
  if (!st || st.provider !== provider) return fail("expired")
  // A QA-marked flow is honoured only while the platform is still in qa mode (the marker was set at start, in a QA context).
  if (st.qa === true && customerAuthV2Mode() !== "qa") return fail("expired")
  const redirect = `${API()}/sedra/customer/auth/${provider}/callback`
  try {
    let idToken = p.id_token
    let name: string | null = null
    if (provider === "google") {
      const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code: p.code, client_id: process.env.CUSTOMER_GOOGLE_CLIENT_ID!, client_secret: process.env.CUSTOMER_GOOGLE_CLIENT_SECRET!, redirect_uri: redirect, grant_type: "authorization_code" }), signal: AbortSignal.timeout(10_000) })
      idToken = (await r.json().catch(() => ({})))?.id_token
    } else {
      const r = await fetch("https://appleid.apple.com/auth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code: p.code, client_id: process.env.CUSTOMER_APPLE_SERVICES_ID!, client_secret: appleClientSecret(), redirect_uri: redirect, grant_type: "authorization_code" }), signal: AbortSignal.timeout(10_000) })
      idToken = (await r.json().catch(() => ({})))?.id_token ?? idToken
      try { const u = JSON.parse(p.user ?? "{}"); name = [u?.name?.firstName, u?.name?.lastName].filter(Boolean).join(" ") || null } catch {}
    }
    if (!idToken) return fail("provider_error")
    if (st.link) {
      // Link mode: verify now (the fresh proof), but attach only when the account page completes with the same
      // signed-in session AND the browser binding (so a flow started by someone else cannot attach to their account).
      const ident = await verifyCustomerIdent(provider, idToken, st.nonce, name)
      const code = `sdr_lnk_${b64u(crypto.randomBytes(24))}`
      await putPending(c, code, { ...st.link, ident })
      return `${ACCOUNT()}/security/link/complete?code=${encodeURIComponent(code)}`
    }
    const s = st.qa === true ? await signInWithProviderTokenQa(c, provider, idToken, st.nonce, name) : await signInWithProviderToken(c, provider, idToken, st.nonce, name)
    const code = await issueCompletionCode(c, { token: s.token, customer_id: s.customer_id!, return_to: st.return_to, claim_available: (s as any).claim_available === true })
    return `${ACCOUNT()}/signin/complete?code=${encodeURIComponent(code)}`
  } catch (e: any) {
    if (st.link) return `${ACCOUNT()}/security?error=link_failed`
    // An existing account at a non-authoritative email: the account page explains how to add the method.
    return fail(e?.details?.reason === "link_required" ? "link_required" : "verification_failed")
  }
}

/* ---------------------------------------------------------------- link mode (web) */

const pending = new Map<string, { v: string; exp: number }>()
const sha = (v: string) => crypto.createHash("sha256").update(v).digest("hex")
async function putPending(c: C, code: string, v: any) {
  const key = `sedra:cust:link:${sha(code)}`
  try { await c.resolve(Modules.CACHE).set(key, v, 120); return } catch {}
  pending.set(key, { v: JSON.stringify(v), exp: Date.now() + 120_000 })
}
async function takePending(c: C, code: string) {
  const key = `sedra:cust:link:${sha(code)}`
  try { const v = await c.resolve(Modules.CACHE).get(key); if (v) { await c.resolve(Modules.CACHE).invalidate(key); return v } } catch {}
  const m = pending.get(key); pending.delete(key)
  return m && m.exp > Date.now() ? JSON.parse(m.v) : null
}

/**
 * Link mode, step 1 (account page, signed-in shopper, signed in within 10 minutes): the provider URL for adding Apple
 * or Google. `binding_hash` is SHA-256 (hex) of a random secret the account page keeps in an HttpOnly cookie of this
 * browser; the state stores it together with the customer.
 */
export async function startLink(c: C, customerId: string, authorization: string | undefined, provider: "apple" | "google", bindingHash: string) {
  return withLinkAudit(c, customerId, provider, async () => {
    await requireStrongRecentSignIn(c, customerId, authorization)
    if (!/^[0-9a-f]{64}$/.test(bindingHash)) throw new FouladError("invalid_input", "binding_hash must be SHA-256 hex", { reason: "invalid_binding" })
    return { url: await startOAuth(c, provider, null, { customer_id: customerId, binding_hash: bindingHash }) }
  })
}

/**
 * Link mode, step 3 (account page, after the provider returned): attaches the verified method only for the SAME
 * signed-in shopper (still within 10 minutes of signing in) and the SAME browser (the binding secret). The code works
 * once, for 2 minutes. Never creates or merges an account; 409 identity_in_use when the method belongs to another.
 */
export async function completeLink(c: C, customerId: string, authorization: string | undefined, code: string, binding: string) {
  return withLinkAudit(c, customerId, "web", () => completeLink_(c, customerId, authorization, code, binding))
}
async function completeLink_(c: C, customerId: string, authorization: string | undefined, code: string, binding: string) {
  await requireStrongRecentSignIn(c, customerId, authorization)
  const p = await takePending(c, String(code))
  const mismatch = () => new FouladError("forbidden", "This link request was not started here. Start again from your account.", { reason: "link_not_bound" })
  if (!p) throw new FouladError("forbidden", "This link request expired. Start again from your account.", { reason: "link_expired" })
  if (p.customer_id !== customerId) throw mismatch()
  const given = sha(String(binding ?? ""))
  if (given.length !== p.binding_hash.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(p.binding_hash))) throw mismatch()
  await linkIdentToCustomer(c, customerId, p.ident as Ident)
  return { linked: (p.ident as Ident).provider.replace(/^sedra_/, "") }
}
