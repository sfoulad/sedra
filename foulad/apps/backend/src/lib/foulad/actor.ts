import { TENANT_MODULE } from "../../modules/tenant"
import { Actor, Role } from "./authz"
import { FouladError } from "./errors"
import { hashSecret, parseToken, safeEqualHex } from "./keys"
import { merchantOnlyActor } from "./merchant-only"
import { blockedTenantsForCredential, isQaCredential } from "./qa-scope"

type Container = any

export async function membershipsOf(container: Container, actorType: "user" | "api_client", actorId: string) {
  const members = await container.resolve(TENANT_MODULE).listTenantMembers({ actor_type: actorType, actor_id: actorId }, { take: 500 })
  return {
    memberships: Object.fromEntries(members.map((m: any) => [m.tenant_id, m.role as Role])) as Record<string, Role>,
    vendorScopes: Object.fromEntries(members.filter((m: any) => m.vendor_id).map((m: any) => [m.tenant_id, m.vendor_id])) as Record<string, string>,
  }
}

/** Authenticates `Authorization: Bearer sdr_ai_...` (or legacy fos_ai_...) API-client credentials. */
export async function actorFromApiKey(container: Container, authorization?: string): Promise<Actor> {
  const token = authorization?.replace(/^Bearer\s+/i, "")
  const parsed = parseToken(token)
  if (!parsed || !/^(fos|sdr)_(ai|int)_/.test(parsed.prefix)) {
    throw new FouladError("unauthenticated", "Missing or malformed Sedra API credential")
  }
  const svc = container.resolve(TENANT_MODULE)
  const [client] = await svc.listApiClients({ key_prefix: parsed.prefix }, { take: 1 })
  // Always hash to keep timing uniform whether or not the prefix exists.
  const presented = hashSecret(parsed.secret)
  if (!client || !safeEqualHex(presented, client.key_hash)) throw new FouladError("unauthenticated", "Invalid Sedra API credential")
  if (client.status !== "active") throw new FouladError("unauthenticated", "Credential revoked")
  if (client.expires_at && new Date(client.expires_at).getTime() < Date.now()) throw new FouladError("unauthenticated", "Credential expired")
  // ADR 0015: a console-issued key stays unusable until an owner of each business activates it.
  if (client.scopes?.pending?.kind === "activation") throw new FouladError("unauthenticated", "Credential awaiting approval by the business owner")
  // An OAuth consent approval whose code the assistant has not exchanged yet never authenticates (ai-authorization.ts).
  if (client.scopes?.connected?.pending) throw new FouladError("unauthenticated", "This AI connection is not connected yet", { reason: "connection_pending" })
  // Coarse last-used tracking (at most once a minute) to avoid a write per request.
  if (!client.last_used_at || Date.now() - new Date(client.last_used_at).getTime() > 60_000) {
    svc.updateApiClients({ id: client.id, last_used_at: new Date() }).catch(() => undefined)
  }
  // Machine identities (every MCP connection) are never platform admins, whoever authorized them (ADR 0015).
  const seats = await membershipsOf(container, "api_client", client.id)
  // QA scope (qa-scope.ts), request time: a test credential keeps only its seats on permanent QA businesses. Its other
  // seats (existing residue, e.g. on noqat or arab-backup) are refused per request; no data is changed.
  const qaCredential = isQaCredential(client)
  const blocked = qaCredential ? await blockedTenantsForCredential(container, client, Object.keys(seats.memberships)) : []
  for (const t of blocked) { delete seats.memberships[t]; delete seats.vendorScopes[t] }
  return merchantOnlyActor({
    type: "api_client",
    id: client.id,
    name: client.name,
    scopes: (client.scopes as any)?.scopes ?? [],
    platformAdmin: false,
    ...seats,
    qaCredential,
    ...(blocked.length ? { qaBlockedTenants: blocked } : {}),
  })
}

export async function isPlatformAdmin(container: Container, userId: string) {
  const [row] = await container.resolve(TENANT_MODULE).listPlatformAdmins({ user_id: userId }, { take: 1 })
  return !!row
}

/** Builds an actor for an authenticated Medusa admin user (human). */
export async function actorFromUser(container: Container, userId: string): Promise<Actor> {
  const platformAdmin = await isPlatformAdmin(container, userId)
  return { type: "user", id: userId, scopes: "*", platformAdmin, ...(await membershipsOf(container, "user", userId)) }
}
