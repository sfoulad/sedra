import { grantStore } from "./claim"
import { countDo } from "./monitor"
import { OAUTH_TOKEN, connectionOf } from "./token-format"

/**
 * Refresh token rotation with reuse detection (finding MCP-SEC-01; RFC 9700 section 4.14.2, OAuth 2.1 section 4.3.1).
 * The policy in one place; the state and the compare-and-set live in the per-connection Durable Object (claim.ts),
 * because Workers KV cannot make "check, then rotate" atomic and the library's own refresh is read, call Sedra, write.
 *
 * What the library does alone: it accepts the current AND the previous refresh token on every request, forever, and
 * each use re-arms the other. A stolen token therefore keeps working and can lock the real client out.
 *
 * What this adds, for grant_type=refresh_token only:
 *  1. Check (before the library, `refreshGuard`). The presented token is compared with the grant's state in one
 *     atomic object operation:
 *       - the current token                          -> allowed
 *       - the previous token, once, within 60 s of the rotation that replaced it, by the grant's own client
 *                                                    -> allowed (a lost response or a retry after a timeout)
 *       - a superseded token, or the previous one past the window or used before
 *                                                    -> REUSE: the whole grant family (grant, all access tokens) ends
 *                                                       at once, Sedra releases the connection, `invalid_grant`
 *       - any other value                            -> left to the library (invalid_grant; a made-up token never
 *                                                       revokes anything)
 *     An allowed token receives a ticket valid for one rotation at the grant's current epoch.
 *  2. Compare-and-set (at the library's grant write, claim.ts). A rotation commits only with a ticket of the current
 *     epoch, which it spends. Two simultaneous refreshes with the same token both pass the check, but only the first
 *     write commits; the second is refused (`RotationConflict`), the client gets `invalid_grant`, and no second token
 *     family exists. The loser's grant is NOT revoked: a duplicate request is not proof of theft. A write to a grant
 *     (or a token of a grant) that was deleted is refused too, so a refresh that was in flight during a revocation
 *     cannot bring the grant back.
 */
export const REFRESH_GRACE_SECONDS = 60

/** Raised by the grant store when a rotation lost the race, or the grant was revoked meanwhile. */
export class RotationConflict extends Error {
  readonly rotationConflict = true
  constructor(readonly reason: string, readonly connection: string) {
    super(`refresh rotation refused: ${reason}`)
  }
}
export const isRotationConflict = (e: unknown): e is RotationConflict => !!e && typeof e === "object" && (e as any).rotationConflict === true

const NO_STORE = { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" }
const invalidGrant = (description: string) => new Response(JSON.stringify({ error: "invalid_grant", error_description: description }), { status: 400, headers: NO_STORE })

/** The library's token id: SHA-256 of the token, lowercase hex. */
async function tokenId(token: string) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** The client the request authenticates as: the form's client_id, or the user of HTTP Basic. */
function clientOf(request: Request, form: FormData): string | null {
  const id = form.get("client_id")
  if (typeof id === "string" && id) return id
  const m = /^Basic\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")
  if (!m) return null
  try {
    const i = atob(m[1]).indexOf(":")
    return i > 0 ? decodeURIComponent(atob(m[1]).slice(0, i)) : null
  } catch {
    return null
  }
}

/** An audit line: the connection and the reason only, never a token, a token id or a secret. */
export function auditRefresh(event: "mcp_refresh_reuse_detected" | "mcp_refresh_client_mismatch" | "mcp_refresh_conflict", o: { connection: string; reason: string }) {
  console.log(JSON.stringify({ event, ref: crypto.randomUUID(), connection: o.connection, reason: o.reason }))
}

/**
 * The refresh check for one token-endpoint request (after the structural gate of bearer-check.ts, so `credential` has the
 * shape of an issued token). Null: let the library handle it. A response: refuse.
 */
export async function refreshGuard(env: { OAUTH_KV: KVNamespace; AUTHZ_CLAIM: DurableObjectNamespace }, request: Request, form: FormData, credential: string): Promise<Response | null> {
  const m = OAUTH_TOKEN.exec(credential)
  if (!m) return null
  const userId = m[1], grantId = m[2], connection = connectionOf(userId)
  const key = `grant:${userId}:${grantId}`
  const hash = await tokenId(credential)
  const client = clientOf(request, form)
  let r: any
  try {
    countDo(1, true) // one object request per refresh for the check (daily usage alerts, monitor.ts)
    r = await grantStore(env.AUTHZ_CLAIM, userId, { op: "refresh_check", key, hash, client })
    if (r.decision === "need_grant") {
      // A grant from before the object kept grants: its KV copy is imported so the compare-and-set covers it too.
      const kvCopy = await env.OAUTH_KV.get(key, "text")
      r = kvCopy === null ? { decision: "pass" } : await grantStore(env.AUTHZ_CLAIM, userId, { op: "refresh_check", key, hash, client, grant: kvCopy })
    }
  } catch {
    // Never decide without the object: a retry is safe, a guess is not.
    return new Response(JSON.stringify({ error: "temporarily_unavailable", error_description: "Try again shortly" }), { status: 503, headers: { ...NO_STORE, "retry-after": "5" } })
  }
  if (r.decision === "reuse") {
    auditRefresh("mcp_refresh_reuse_detected", { connection, reason: String(r.reason) })
    await revokeFamilyInKv(env, userId, grantId)
    return invalidGrant("Invalid refresh token")
  }
  if (r.decision === "deny") {
    auditRefresh("mcp_refresh_client_mismatch", { connection, reason: String(r.reason) })
    return invalidGrant("Invalid refresh token")
  }
  return null
}

/** The object already ended the family; this removes the Workers KV copies (best effort, the object is read first). */
async function revokeFamilyInKv(env: { OAUTH_KV: KVNamespace }, userId: string, grantId: string) {
  try {
    const listed = await env.OAUTH_KV.list({ prefix: `token:${userId}:${grantId}:` })
    await Promise.all(listed.keys.map((k) => env.OAUTH_KV.delete(k.name)))
    await env.OAUTH_KV.delete(`grant:${userId}:${grantId}`)
  } catch {
    /* the object's tombstones already refuse every read */
  }
}

/** Runs the library; a refused rotation answers `invalid_grant` instead of a server error. */
export async function withRotationConflict(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run()
  } catch (e) {
    if (isRotationConflict(e)) return invalidGrant("Invalid refresh token")
    throw e
  }
}
