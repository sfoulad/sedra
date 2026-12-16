import { CONNECTION_ID, USER_ID } from "./token-format"

/**
 * Authenticated grant user ids. From this release on, a grant's userId is "<connection id>.<tag>", the tag being the
 * first 22 base64url characters (132 bits) of HMAC-SHA256(SESSION_ENCRYPTION_KEY, "sedra-oauth-user:<connection id>").
 * A bearer token, code or refresh token naming a userId whose tag does not verify is refused before any lookup, and
 * connection ids cannot be rotated without the key. Grants issued before carry the bare connection id ("legacy"):
 * they are checked against the registry of grants that existed (legacy.ts).
 * Without SESSION_ENCRYPTION_KEY (local development only; production refuses sign-in without it) ids are not signed
 * and every well-formed id is accepted ("unsigned").
 */
const LABEL = "sedra-oauth-user:"
const keyOf = (secret?: string) => (secret && secret.length >= 32 ? secret : null)
async function tag(secret: string, connectionId: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(LABEL + connectionId)))
  return btoa(String.fromCharCode(...mac)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 22)
}
function same(a: string, b: string) {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

/** The userId for a new grant of connection `connectionId`. */
export async function signedUserId(secret: string | undefined, connectionId: string) {
  const k = keyOf(secret)
  return k ? `${connectionId}.${await tag(k, connectionId)}` : connectionId
}

export type UserIdKind = "signed" | "legacy" | "unsigned" | "forged"
/** What a well-formed userId is; "forged": a tag that does not verify, or not a userId at all. */
export async function userIdKind(secret: string | undefined, userId: string): Promise<UserIdKind> {
  if (!USER_ID.test(userId)) return "forged"
  const k = keyOf(secret)
  const [connectionId, t] = userId.split(".")
  if (!k) return "unsigned"
  if (t === undefined) return CONNECTION_ID.test(connectionId) ? "legacy" : "forged"
  return same(t, await tag(k, connectionId)) ? "signed" : "forged"
}
