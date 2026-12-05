/**
 * Apple's appAccountToken is a UUID the app sets on a purchase; it comes back inside Apple's signed notification.
 * Sedra issues it: a tenant id is "ten_" + a 26 character ULID (Crockford base32, 128 bits), which maps one to one
 * onto a UUID. The tenant of a notification is read back from the signed token, never from a client request.
 *
 * Accepted limit: a client could set another business's token on its own purchase (it would then pay for that
 * business's plan). The first purchased event binds provider_subscription_id to the business, and a later event for a
 * different subscription is refused (service.ts), so a bound subscription cannot be redirected.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const PREFIX = "ten_"

export function tenantIdToAppAccountToken(tenantId: string): string {
  if (!tenantId.startsWith(PREFIX)) throw new Error("not a tenant id")
  const ulid = tenantId.slice(PREFIX.length).toUpperCase()
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(ulid)) throw new Error("not a ULID tenant id")
  let n = 0n
  for (const ch of ulid) n = (n << 5n) | BigInt(ALPHABET.indexOf(ch))
  const h = n.toString(16).padStart(32, "0")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** The tenant id for a token Sedra issued, or null when the value is not a well formed UUID. */
export function appAccountTokenToTenantId(token: unknown): string | null {
  if (typeof token !== "string" || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(token)) return null
  let n = BigInt(`0x${token.replace(/-/g, "")}`)
  let ulid = ""
  for (let i = 0; i < 26; i++) { ulid = ALPHABET[Number(n & 31n)] + ulid; n >>= 5n }
  return /^[0-7]/.test(ulid) ? `${PREFIX}${ulid}` : null
}
