import crypto from "crypto"

/**
 * Private QA storefront link (D15 QA mode). A signed, expiring token that lets an authorised person open ONE test business's
 * storefront on a real phone, although public site resolution refuses test businesses.
 *
 * - Issued only through POST /sedra/app/qa/storefront-link, to platform admins and QA identities (api/foulad/app/qa/storefront-link).
 * - Stateless: `qa_` + base64url(payload) + base64url(HMAC-SHA256), 43 characters of signature. The payload names exactly one business
 *   and an expiry (default 8 hours, at most 24). The key is derived from the server's JWT secret with a domain label, so no new
 *   secret exists and no other token type can be replayed as a QA link.
 * - Core honours it only after re-checking that the business is STILL flagged `settings.test_business === true` and active
 *   (qa-context.ts, sites/resolve). The token never names a business Core would treat as real; a real business's id in a token
 *   (forged or stale) is refused because the check is made on the business, never on the token.
 * - It grants no account, no session and no role: it makes a test storefront reachable and puts the request in the QA context.
 * - The charset is the one the storefront accepts for its preview cookie, so it can travel the same way (cookie, never a path).
 */
export const QA_LINK_HEADER = "x-sedra-qa-link"
export const QA_LINK_PREFIX = "qa_"
export const QA_LINK_DEFAULT_TTL_S = 8 * 3600
export const QA_LINK_MAX_TTL_S = 24 * 3600
const SIG_LEN = 43
const LABEL = "sedra:qa-storefront-link:v1"
const SHAPE = /^qa_[A-Za-z0-9_-]{60,300}$/

const b64 = (b: Buffer) => b.toString("base64url")
const key = (secret: string) => crypto.createHmac("sha256", secret).update(LABEL).digest()
const sign = (secret: string, payload: string) => b64(crypto.createHmac("sha256", key(secret)).update(payload).digest())

export type QaLinkClaims = { tenantId: string; expiresAt: number }

/** Issues a link for one business. `ttlSeconds` is clamped to 60 seconds..24 hours. */
export function issueQaLinkToken(secret: string, tenantId: string, ttlSeconds: number = QA_LINK_DEFAULT_TTL_S, nowMs: number = Date.now()): { token: string; expires_at: string } {
  if (!secret || secret.length < 16) throw new Error("A server secret is required to sign a QA link")
  const ttl = Math.min(QA_LINK_MAX_TTL_S, Math.max(60, Math.floor(ttlSeconds)))
  const exp = Math.floor(nowMs / 1000) + ttl
  const payload = b64(Buffer.from(JSON.stringify({ v: 1, t: tenantId, e: exp, n: crypto.randomBytes(6).toString("base64url") })))
  return { token: `${QA_LINK_PREFIX}${payload}${sign(secret, payload)}`, expires_at: new Date(exp * 1000).toISOString() }
}

/** The claims of a genuine, unexpired token, else null. Constant-time signature check; never throws. */
export function verifyQaLinkToken(secret: string | undefined, token: unknown, nowMs: number = Date.now()): QaLinkClaims | null {
  try {
    if (!secret || typeof token !== "string" || !SHAPE.test(token)) return null
    const body = token.slice(QA_LINK_PREFIX.length)
    const payload = body.slice(0, -SIG_LEN), sig = body.slice(-SIG_LEN)
    const want = Buffer.from(sign(secret, payload)), got = Buffer.from(sig)
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null
    const c = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    if (c?.v !== 1 || typeof c.t !== "string" || !c.t || typeof c.e !== "number") return null
    if (c.e * 1000 <= nowMs || c.e * 1000 > nowMs + (QA_LINK_MAX_TTL_S + 60) * 1000) return null
    return { tenantId: c.t, expiresAt: c.e }
  } catch {
    return null
  }
}
