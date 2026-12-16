/**
 * Exact shapes of what this gateway stores, checked before any Durable Object or KV lookup, so a made-up bearer token
 * costs no storage request and cannot reach a connection's object.
 *  - A Sedra connection id: Core's API client id, "apic_" + a ULID.
 *  - The OAuth grant's userId: the connection id, followed for grants issued from this release on by "." and a
 *    22-character HMAC tag (grant-id.ts). Grants issued before carry the bare connection id ("legacy").
 *  - An OAuth token from the library: <userId>:<grant id, 16 chars>:<secret, 32 chars> (the library's
 *    isIssuedTokenFormat). An authorization code has the same shape.
 *  - The library's records: grant:<userId>:<grant id>, token:<userId>:<grant id>:<sha-256 hex>.
 */
const ULID = "[0-9A-HJKMNP-TV-Z]{26}"
export const CONNECTION_ID = new RegExp(`^apic_${ULID}$`)
const USER = `apic_${ULID}(?:\\.[A-Za-z0-9_-]{22})?`
export const USER_ID = new RegExp(`^${USER}$`)
export const OAUTH_TOKEN = new RegExp(`^(${USER}):([A-Za-z0-9_-]{16}):[A-Za-z0-9_-]{32}$`)
export const GRANT_KEY = new RegExp(`^grant:(${USER}):[A-Za-z0-9_-]{16}$`)
export const TOKEN_KEY = new RegExp(`^token:(${USER}):[A-Za-z0-9_-]{16}:[0-9a-f]{64}$`)
export const TOKEN_LIST_PREFIX = new RegExp(`^token:(${USER}):[A-Za-z0-9_-]{16}:$`)
/** The Sedra connection id inside a grant userId. */
export const connectionOf = (userId: string) => userId.split(".")[0]
