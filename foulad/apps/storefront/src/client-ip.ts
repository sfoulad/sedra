/**
 * The shopper's IP, signed for Sedra Core (pure, unit-tested). Core calls made by this Worker otherwise carry the
 * Worker's egress address, shared by every shopper, so per-person abuse limits (email codes, route limits) could not
 * tell shoppers apart. Same scheme as the MCP gateway (mcp-gateway/src/security.ts signedClientIpHeaders) with its own
 * secret and message prefix: headers x-sedra-client-ip, -ts, -sig, where sig = base64url(HMAC-SHA256(secret,
 * "storefront:<ip>.<unix seconds>")). Core accepts it for 60 seconds (lib/foulad/client-ip.ts verifiedStorefrontIp).
 * SEDRA_STOREFRONT_IP_SECRET is a Worker secret (at least 32 characters) with the same value as the Railway variable;
 * without it nothing is sent and Core falls back to the address it sees.
 */
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

export async function storefrontIpSignature(secret: string, ip: string, ts: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return b64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`storefront:${ip}.${ts}`))))
}

export async function signedClientIpHeaders(ip: string | null | undefined, secret?: string, now = Date.now()): Promise<Record<string, string>> {
  if (!ip || !secret || secret.length < 32 || ip.length > 64) return {}
  const ts = String(Math.floor(now / 1000))
  return { "x-sedra-client-ip": ip, "x-sedra-client-ip-ts": ts, "x-sedra-client-ip-sig": await storefrontIpSignature(secret, ip, ts) }
}
