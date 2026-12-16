import crypto from "crypto"

/**
 * The caller's IP address for rate limits and abuse checks. One place, used by every limiter.
 *
 * api.sedra.one is served by Railway's edge (a direct CNAME, not proxied by Cloudflare), so headers a client sends
 * itself, such as cf-connecting-ip or the left-most x-forwarded-for entry, are NOT trusted: anyone could pick their
 * own rate-limit bucket. Order:
 * 1. The Sedra MCP gateway's forwarded client IP, only when it carries a valid HMAC made with
 *    MCP_GATEWAY_SHARED_SECRET (Railway and Worker secret) over "<ip>.<unix seconds>", at most 60 s old. Without it
 *    every sign-in that passes through the gateway would share the gateway's egress address. Then the same for a
 *    storefront Worker, with its own SEDRA_STOREFRONT_IP_SECRET over "storefront:<ip>.<unix seconds>".
 * 2. A proxy header ONLY when explicitly configured with SEDRA_TRUSTED_IP_HEADER (for example x-real-ip, once
 *    proven in production that the platform overwrites it). By default no such header is trusted: a client may send
 *    its own X-Real-IP.
 * 3. The right-most x-forwarded-for entry (appended by the platform proxy), then the socket address.
 * GET /sedra/app/diagnostics/client-ip (dev-secret guarded) shows the caller's own view, to prove this in production.
 */
export const GATEWAY_IP_HEADER = "x-sedra-client-ip"
export const GATEWAY_IP_TS_HEADER = "x-sedra-client-ip-ts"
export const GATEWAY_IP_SIG_HEADER = "x-sedra-client-ip-sig"
const MAX_SKEW_S = 60

type Headers = Record<string, string | string[] | undefined>
type Req = { headers: Headers; ip?: string; socket?: { remoteAddress?: string } }

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[v.length - 1] : v)?.trim() || ""
const plausibleIp = (s: string) => /^[0-9a-fA-F:.]{2,45}$/.test(s)

export function gatewayIpSignature(secret: string, ip: string, ts: string) {
  return crypto.createHmac("sha256", secret).update(`${ip}.${ts}`).digest("base64url")
}

/** The client IP forwarded by the MCP gateway, or null when absent, unsigned, stale or forged. */
export function verifiedGatewayIp(headers: Headers, secret = process.env.MCP_GATEWAY_SHARED_SECRET ?? "", now = Date.now()) {
  if (secret.length < 32) return null
  const ip = one(headers[GATEWAY_IP_HEADER]), ts = one(headers[GATEWAY_IP_TS_HEADER]), sig = one(headers[GATEWAY_IP_SIG_HEADER])
  if (!ip || !ts || !sig || !plausibleIp(ip) || !/^\d{9,12}$/.test(ts)) return null
  if (Math.abs(now / 1000 - Number(ts)) > MAX_SKEW_S) return null
  const want = Buffer.from(gatewayIpSignature(secret, ip, ts)), got = Buffer.from(sig)
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null
  return ip
}

/**
 * The shopper's IP forwarded by a Sedra storefront Worker, signed with its own secret SEDRA_STOREFRONT_IP_SECRET
 * (Railway variable and Worker secret, at least 32 characters; never the gateway's): the same headers as the gateway,
 * sig = base64url(HMAC-SHA256(secret, "storefront:<ip>.<unix seconds>")), at most 60 s old. The prefix keeps a
 * storefront signature from ever passing as a gateway one. Null without a valid signature.
 */
export function verifiedStorefrontIp(headers: Headers, secret = process.env.SEDRA_STOREFRONT_IP_SECRET ?? "", now = Date.now()) {
  if (secret.length < 32) return null
  const ip = one(headers[GATEWAY_IP_HEADER]), ts = one(headers[GATEWAY_IP_TS_HEADER]), sig = one(headers[GATEWAY_IP_SIG_HEADER])
  if (!ip || !ts || !sig || !plausibleIp(ip) || !/^\d{9,12}$/.test(ts)) return null
  if (Math.abs(now / 1000 - Number(ts)) > MAX_SKEW_S) return null
  const want = Buffer.from(crypto.createHmac("sha256", secret).update(`storefront:${ip}.${ts}`).digest("base64url")), got = Buffer.from(sig)
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null
  return ip
}

/**
 * The client_id the MCP gateway attests it resolved through a Client ID Metadata Document (x-sedra-client-cimd,
 * -ts, -sig: HMAC with MCP_GATEWAY_SHARED_SECRET over "cimd:<client_id>.<unix seconds>", at most 60 s old), or null.
 * Only such an attested client can be shown as verified; a direct API call cannot claim it.
 */
export function verifiedGatewayCimd(headers: Headers, secret = process.env.MCP_GATEWAY_SHARED_SECRET ?? "", now = Date.now()) {
  if (secret.length < 32) return null
  let id: string
  try { id = decodeURIComponent(one(headers["x-sedra-client-cimd"])) } catch { return null }
  const ts = one(headers["x-sedra-client-cimd-ts"]), sig = one(headers["x-sedra-client-cimd-sig"])
  if (!id || id.length > 200 || !/^\d{9,12}$/.test(ts) || !sig) return null
  if (Math.abs(now / 1000 - Number(ts)) > MAX_SKEW_S) return null
  const want = Buffer.from(crypto.createHmac("sha256", secret).update(`cimd:${id}.${ts}`).digest("base64url")), got = Buffer.from(sig)
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null
  return id
}

/**
 * The MCP gateway's signed request to release (disconnect) an AI connection whose OAuth grant it lost:
 * x-sedra-release-ts and x-sedra-release-sig = base64url(HMAC-SHA256(MCP_GATEWAY_SHARED_SECRET,
 * "release:<connection id>.<unix seconds>")), at most 60 s old. False without a valid signature or secret.
 */
export function verifiedGatewayRelease(headers: Headers, id: string, secret = process.env.MCP_GATEWAY_SHARED_SECRET ?? "", now = Date.now()) {
  if (secret.length < 32 || !id) return false
  const ts = one(headers["x-sedra-release-ts"]), sig = one(headers["x-sedra-release-sig"])
  if (!/^\d{9,12}$/.test(ts) || !sig) return false
  if (Math.abs(now / 1000 - Number(ts)) > MAX_SKEW_S) return false
  const want = Buffer.from(crypto.createHmac("sha256", secret).update(`release:${id}.${ts}`).digest("base64url")), got = Buffer.from(sig)
  return want.length === got.length && crypto.timingSafeEqual(want, got)
}

/**
 * The MCP gateway's signed usage alert: x-sedra-alert-ts and x-sedra-alert-sig = base64url(HMAC-SHA256(
 * MCP_GATEWAY_SHARED_SECRET, "usage-alert:<fields>.<unix seconds>")), at most 60 s old.
 */
export function verifiedGatewayUsageAlert(headers: Headers, fields: string, secret = process.env.MCP_GATEWAY_SHARED_SECRET ?? "", now = Date.now()) {
  if (secret.length < 32 || !fields) return false
  const ts = one(headers["x-sedra-alert-ts"]), sig = one(headers["x-sedra-alert-sig"])
  if (!/^\d{9,12}$/.test(ts) || !sig) return false
  if (Math.abs(now / 1000 - Number(ts)) > MAX_SKEW_S) return false
  const want = Buffer.from(crypto.createHmac("sha256", secret).update(`usage-alert:${fields}.${ts}`).digest("base64url")), got = Buffer.from(sig)
  return want.length === got.length && crypto.timingSafeEqual(want, got)
}

export type ClientIpSource = "gateway_signed" | "storefront_signed" | "trusted_header" | "x_forwarded_for_rightmost" | "socket" | "unknown"

/** The chosen IP and where it came from (see clientIp). */
export function clientIpDetails(req: Req, env: Record<string, string | undefined> = process.env): { ip: string; source: ClientIpSource; trusted_header: string | null } {
  const fromGateway = verifiedGatewayIp(req.headers, env.MCP_GATEWAY_SHARED_SECRET ?? "")
  const configured = (env.SEDRA_TRUSTED_IP_HEADER ?? "").trim().toLowerCase()
  // A proxy header is trusted only when explicitly configured (and never one a client may always set itself).
  const trusted = configured && configured !== "none" && /^[a-z0-9-]{1,64}$/.test(configured) && !["x-forwarded-for", "cf-connecting-ip"].includes(configured) ? configured : null
  if (fromGateway) return { ip: fromGateway, source: "gateway_signed", trusted_header: trusted }
  const fromStorefront = verifiedStorefrontIp(req.headers, env.SEDRA_STOREFRONT_IP_SECRET ?? "")
  if (fromStorefront) return { ip: fromStorefront, source: "storefront_signed", trusted_header: trusted }
  if (trusted) {
    const v = one(req.headers[trusted])
    if (v && plausibleIp(v)) return { ip: v, source: "trusted_header", trusted_header: trusted }
  }
  // The right-most entry is the one appended by the platform proxy in front of Core; entries to its left are
  // whatever the client sent.
  const xff = String(Array.isArray(req.headers["x-forwarded-for"]) ? req.headers["x-forwarded-for"].join(",") : req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  const last = xff[xff.length - 1]
  if (last && plausibleIp(last)) return { ip: last, source: "x_forwarded_for_rightmost", trusted_header: trusted }
  const socket = req.socket?.remoteAddress || req.ip
  if (socket) return { ip: socket, source: "socket", trusted_header: trusted }
  return { ip: "unknown", source: "unknown", trusted_header: trusted }
}

export function clientIp(req: Req, env: Record<string, string | undefined> = process.env): string {
  return clientIpDetails(req, env).ip
}

/** Candidate headers as THIS request carried them (for the caller's own diagnostics; nothing is stored). */
export const CLIENT_IP_CANDIDATE_HEADERS = ["x-real-ip", "x-forwarded-for", "cf-connecting-ip", "true-client-ip", "forwarded", "x-railway-edge", GATEWAY_IP_HEADER, GATEWAY_IP_TS_HEADER] as const

/**
 * The client IP for per-person abuse limits, or null when there is none. A Sedra Worker's requests carry the shopper's
 * IP signed (gateway or storefront); without a valid signature the address Core sees is used (the right-most
 * x-forwarded-for entry), which for a Worker is its egress address. Nothing a client sends unsigned (cf-worker,
 * cf-connecting-ip, ...) changes this: api.sedra.one is reached directly, not through Cloudflare.
 */
export function attributableClientIp(req: Req, env: Record<string, string | undefined> = process.env): string | null {
  if (!req?.headers) return null
  const d = clientIpDetails(req, env)
  return d.source === "unknown" ? null : d.ip
}
