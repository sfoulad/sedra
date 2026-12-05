import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { Modules } from "@medusajs/framework/utils"
import { TEST_IDENTITY_FLAG, hasTestIdentityFlag, isFlaggedTestBusiness } from "./production-metrics"
import { isTestEmail } from "./test-accounts"
import type { Actor } from "./authz"
import { PERMANENT_QA_BUSINESSES as PERMANENT_LIST } from "./onboarding/qa-permanent"

/**
 * QA scope (owner decision 2026-11-30): QA activity stays inside the permanent QA businesses.
 *
 * Root cause this closes: QA sessions were confined to "test businesses" (a qa- handle or settings.test_business),
 * and businesses could be flagged and unflagged. Suites wrote to noqat and arab-backup while they were flagged: QA
 * identities became their owners, invited team members there and seated QA credentials on them (one credential could
 * also hold seats on several businesses at once). The flags changed later, the seats and memberships stayed.
 *
 * The rule, enforced in Core (not only in the suites):
 * - A QA ACTOR is a person in a QA session (QA secret) or carrying the authoritative test-identity flag
 *   ("user".metadata.sedra_qa_identity), unless they act as a platform administrator. Real owners and platform
 *   administrators are unaffected.
 * - A credential issued by a QA actor, or classified as a test credential (foulad_api_client.test_identity), may only
 *   be seated on a PERMANENT QA business: settings.test_business = true AND on PERMANENT_QA_BUSINESSES.
 * - A credential with ANY seat on a permanent QA business is a QA credential: every seat must then be on a permanent
 *   QA business, whoever issues it.
 * - Request time (existing residue): a test credential (test_identity, or issued in a QA session) is refused on every
 *   business outside the permanent list, and its connect code cannot be redeemed there. No data changes.
 * - Seller applications by a QA actor target QA businesses only; an approved own_store becomes a QA business.
 * - A test identity is never seated by a platform administrator on a non-permanent business.
 * - A QA actor may not create invitations, connections or credentials on a non-QA business, nor join one through an
 *   invitation (email-bound at sign-in, or by code). For invitations and confinement a QA business is a permanent QA
 *   business, or a flagged business created for QA on purpose (isQaScopedBusiness).
 * - Every refusal is a 403 with details.reason "qa_credential_scope" and an audit row (capability
 *   "qa.scope.refused", status "denied").
 */
type C = any

/**
 * The permanent QA businesses: the one list in onboarding/qa-permanent.ts (qa-shop, qa-market, qa-sedra-app-1 by id).
 * Here a business must ALSO carry settings.test_business; qa-sedra-app-1 is matched by its id or, for the synthetic
 * local seed (a different id), by its handle while flagged.
 */
export const PERMANENT_QA_BUSINESSES: ReadonlyArray<{ handle: string; id?: string }> = PERMANENT_LIST.map(({ handle, id }) => (id ? { handle, id } : { handle }))
export const QA_SCOPE_REASON = "qa_credential_scope"

type TenantLike = { id?: string | null; handle?: string | null; settings?: unknown } | null | undefined

const settingsOf = (t: TenantLike): any => {
  const s = t?.settings
  if (typeof s === "string") {
    try { return JSON.parse(s) } catch { return {} }
  }
  return s ?? {}
}

/** test_business = true AND on the permanent list (by handle, or by the recorded id). */
export function isPermanentQaBusiness(t: TenantLike): boolean {
  if (!t || !isFlaggedTestBusiness(t)) return false
  return PERMANENT_QA_BUSINESSES.some((p) => p.handle === t.handle || (!!p.id && p.id === t.id))
}

/**
 * A QA business: a permanent QA business, or a flagged business created for QA on purpose: by a QA identity through
 * self-service onboarding (settings.onboarding.qa_plan) or by a platform administrator as a test business
 * (settings.qa_created, set at creation only). A business that is merely flagged test_business is not enough: that
 * is how noqat and arab-backup, real businesses, were reached.
 */
export function isQaScopedBusiness(t: TenantLike): boolean {
  if (isPermanentQaBusiness(t)) return true
  const s = settingsOf(t)
  return s?.test_business === true && (s?.onboarding?.qa_plan === true || s?.qa_created === true)
}

/** A test credential: classified at issue time (test_identity) or issued in a QA session (scopes.issued_in_qa_session). */
export function isQaCredential(client: { test_identity?: boolean | null; scopes?: any } | null | undefined): boolean {
  if (!client) return false
  return client.test_identity === true || typeof client.scopes?.issued_in_qa_session === "string"
}

/**
 * QA actor: a person in a QA session or carrying the test-identity flag (unless acting as a platform administrator),
 * or an API credential that is a test credential. Fails closed: a lookup error counts as QA (the action is refused).
 */
export async function isQaActor(c: C, actor: (Actor & { qaCredential?: boolean }) | null | undefined): Promise<boolean> {
  if (!actor) return false
  if (actor.type === "api_client") {
    if (typeof actor.qaCredential === "boolean") return actor.qaCredential
    try {
      const [client] = await c.resolve(TENANT_MODULE).listApiClients({ id: actor.id }, { take: 1 })
      return isQaCredential(client)
    } catch {
      return true
    }
  }
  if (actor.type !== "user") return false
  if (actor.qaSession === true) return true
  if (actor.platformAdmin === true || actor.platformRole === true) return false
  try {
    return await hasTestIdentityFlag(c, actor.id)
  } catch {
    return true
  }
}

/** A person who is a test identity: the authoritative flag or a reserved test address. Fails closed (true) on errors. */
export async function isTestIdentityUser(c: C, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false
  try {
    const [u] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
    return u?.metadata?.[TEST_IDENTITY_FLAG] === true || isTestEmail(u?.email)
  } catch {
    return true
  }
}

async function auditRefusal(c: C, actor: { type: string; id: string; qaSession?: boolean } | null, tenantId: string | null, what: string, detail: Record<string, unknown>) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: actor?.type ?? "system", actor_id: actor?.id ?? "sedra", tenant_id: tenantId, capability: "qa.scope.refused", action_class: "sensitive",
      // error set: counted as a security refusal in the platform metrics (never as an approval rejection).
      status: "denied", error: `forbidden: ${QA_SCOPE_REASON}`, channel: `app${actor?.qaSession ? ".qa" : ""}`, input_redacted: { action: what, ...detail }, result_summary: { reason: QA_SCOPE_REASON }, duration_ms: 0,
    })
  } catch (e: any) {
    c.resolve("logger")?.error?.(`[sedra] QA scope audit failed: ${e?.message ?? e}`)
  }
  c.resolve("logger")?.warn?.(`[sedra] QA scope refused: ${what} on ${tenantId ?? "-"}`)
}

function refusal(what: string) {
  return new FouladError("forbidden", `QA sessions, test identities and test credentials can only ${what} on the permanent QA businesses (${QA_SCOPE_REASON})`, { reason: QA_SCOPE_REASON })
}

/** The 403 alone, for callers that write their own audit row (the capability pipeline's denied row). */
export const qaScopeError = (what: string) => refusal(what)

async function loadTenants(c: C, ids: string[]) {
  const uniq = [...new Set(ids.filter(Boolean))]
  if (!uniq.length) return []
  return c.resolve(TENANT_MODULE).listTenants({ id: uniq }, { take: uniq.length })
}

/**
 * Seats for a credential: `tenantIds` are the businesses it would hold seats on after the change (existing seats
 * included). The credential is QA when a QA actor issues or approves it, when it is a test credential, or when ANY of
 * its seats is on a permanent QA business; then EVERY seat must be on a permanent QA business. Refusals are audited,
 * 403 qa_credential_scope.
 */
export async function assertCredentialSeats(c: C, o: { actor?: Actor | null; client?: { id?: string; test_identity?: boolean | null; scopes?: any } | null; tenantIds: string[]; action: string }) {
  const tenants = await loadTenants(c, o.tenantIds)
  const onPermanent = tenants.some((t: any) => isPermanentQaBusiness(t))
  const qa = isQaCredential(o.client) || onPermanent || (await isQaActor(c, o.actor))
  const outside = qa ? tenants.filter((t: any) => !isPermanentQaBusiness(t)) : []
  if (!outside.length) return
  for (const t of outside) await auditRefusal(c, o.actor ?? null, t.id, o.action, { api_client_id: o.client?.id ?? null, qa_credential: isQaCredential(o.client), with_permanent_qa_seat: onPermanent })
  throw refusal("hold credentials")
}

/**
 * Request time (existing residue): a test credential is usable on permanent QA businesses only. Returns the
 * businesses among `tenantIds` where it must be refused. Fails closed: a lookup error blocks every one.
 */
export async function blockedTenantsForCredential(c: C, client: { test_identity?: boolean | null; scopes?: any } | null | undefined, tenantIds: string[]): Promise<string[]> {
  if (!isQaCredential(client) || !tenantIds.length) return []
  try {
    const tenants = await loadTenants(c, tenantIds)
    const ok = new Set(tenants.filter((t: any) => isPermanentQaBusiness(t)).map((t: any) => t.id))
    return tenantIds.filter((id) => !ok.has(id))
  } catch {
    return [...tenantIds]
  }
}

/** Audits and returns the 403 for a request-time refusal (credential use, connect code). */
export async function credentialUseRefused(c: C, actor: { type: string; id: string } | null, tenantId: string | null, action: string, detail: Record<string, unknown> = {}) {
  await auditRefusal(c, actor, tenantId, action, detail)
  return refusal("be used")
}

/** A test identity may be seated (by anyone, platform administrators included) only on a permanent QA business. */
export async function assertTestIdentitySeat(c: C, by: Actor | null, userId: string, tenant: TenantLike, action: string) {
  if (!(await isTestIdentityUser(c, userId))) return
  if (isPermanentQaBusiness(tenant)) return
  await auditRefusal(c, by, (tenant as any)?.id ?? null, action, { user_id: userId })
  throw refusal("hold seats")
}

/** Invitations, connections and joins by a QA actor: only on a QA business (permanent, or QA-onboarded). */
export async function assertQaActorMayAct(c: C, actor: Actor | null | undefined, tenantOrId: TenantLike | string, action: string) {
  if (!(await isQaActor(c, actor))) return
  const t = typeof tenantOrId === "string" ? (await loadTenants(c, [tenantOrId]))[0] : tenantOrId
  if (t && isQaScopedBusiness(t)) return
  await auditRefusal(c, actor ?? null, t?.id ?? null, action, {})
  throw refusal(action === "invitations.accept" ? "join businesses" : "act")
}

/**
 * The email-bound invitation path at sign-in: invitations a QA identity may NOT accept (non-QA businesses) are
 * skipped and audited (left pending for a real person to redeem by code), never accepted.
 */
export async function partitionInvitationsForQaIdentity(c: C, userId: string, qaIdentity: boolean, invites: any[]) {
  if (!qaIdentity || !invites.length) return { accept: invites, refused: [] as any[] }
  let tenants: any[] = []
  try { tenants = await loadTenants(c, invites.map((i) => i.tenant_id)) } catch { tenants = [] } // fail closed: accept none
  const ok = new Set(tenants.filter((t: any) => isQaScopedBusiness(t)).map((t: any) => t.id))
  const accept = invites.filter((i) => ok.has(i.tenant_id))
  const refused = invites.filter((i) => !ok.has(i.tenant_id))
  for (const i of refused) await auditRefusal(c, { type: "user", id: userId }, i.tenant_id, "invitations.accept", { invitation_id: i.id, via: "sign_in_email" })
  return { accept, refused }
}
