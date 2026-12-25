import crypto from "crypto"
import { disablePushForSessions } from "./push-devices"
import { endActAsGrantsForSessions } from "./act-as-end"
import jwt from "jsonwebtoken"
import { Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow, updateUsersWorkflow } from "@medusajs/medusa/core-flows"
import { APP_ACCESS_MODULE } from "../../modules/app-access"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { actorFromUser } from "./actor"
import { hashInviteCode } from "./invites"
import { devSessionsRestricted, isTestEmail } from "./test-accounts"
import { QA_SESSION_PROVIDER, testCredential, testCredentialsEnabled, type TestCredential } from "./qa-auth"
import { audit } from "./admin-audit"
import { isProductionRuntime } from "./runtime-env"
import { identityProvider, registerIdentityProvider, type VerifiedIdentity } from "./identity"
import { assertWithinLimit, staffUsage } from "./business-modules"
import type { Actor } from "./authz"
import { hasTestIdentityFlag, markTestIdentity, TEST_IDENTITY_FLAG } from "./production-metrics"
import { assertQaActorMayAct, isQaScopedBusiness, partitionInvitationsForQaIdentity } from "./qa-scope"
import { kvDel, kvGet, kvSet, withLock } from "./onboarding/kv"
import { isOnlyOwnerOfKind, withTenantOwnerLock } from "./tenant-owner-lock"
import { assertAccountActive } from "./account-deleted"
import { adminLinkRequired, appleEmailAuthoritative, asciiEmail, claimTrue, emailProven, googleEmailAuthoritative, identityRowProves, ilikeExact, linkRequired, PROVEN_EMAIL_KEY, providerEmail } from "./identity-policy"
export { adminLinkRequired, appleEmailAuthoritative, emailProven, googleEmailAuthoritative, ilikeExact, linkRequired } from "./identity-policy"

type Container = any
export type { VerifiedIdentity }
export type Provider = string

const ACCESS_TTL_S = 30 * 60
const REFRESH_TTL_MS = 60 * 864e5
const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean)

/* ---------------- Provider token verification ---------------- */

const jwksClients: Record<string, any> = {}
function jwks(uri: string) {
  if (!jwksClients[uri]) {
    const jwksClient = require("jwks-rsa")
    jwksClients[uri] = jwksClient({ jwksUri: uri, cache: true, cacheMaxAge: 6 * 3600e3, rateLimit: true })
  }
  return jwksClients[uri]
}

export function verifyJwt(token: string, jwksUri: string, opts: jwt.VerifyOptions): Promise<any> {
  const client = jwks(jwksUri)
  const getKey = (header: any, cb: any) => client.getSigningKey(header.kid, (err: any, key: any) => cb(err, key?.getPublicKey()))
  return new Promise((resolve, reject) => jwt.verify(token, getKey, { ...opts, algorithms: ["RS256"] }, (err, decoded) => (err ? reject(err) : resolve(decoded))))
}

/**
 * Sign in with Apple. The app generates a random nonce, passes SHA-256(nonce) to
 * ASAuthorizationAppleIDRequest, and sends the raw nonce here with the identity token.
 */
export async function verifyApple(identityToken: string, rawNonce: string | undefined, fullName?: string | null): Promise<VerifiedIdentity> {
  const audience = list(process.env.APPLE_AUDIENCES)
  if (!audience.length) throw new FouladError("conflict", "Sign in with Apple is not configured (APPLE_AUDIENCES)")
  let c: any
  try {
    c = await verifyJwt(identityToken, "https://appleid.apple.com/auth/keys", { issuer: "https://appleid.apple.com", audience: audience as [string, ...string[]] })
  } catch (e: any) {
    throw rejectToken("apple", "Invalid Apple identity token", e)
  }
  // The nonce is required for every Apple audience (app and web Services ID alike), so no web-only list is needed.
  // A missing or wrong-typed nonce (e.g. a number from an unchecked body) is a 401, never a 500.
  if (typeof rawNonce !== "string" || !rawNonce || rawNonce.length > 512) throw new FouladError("unauthenticated", "Apple nonce mismatch")
  if (typeof c.nonce !== "string" || !safeEqual(c.nonce, nonceCommitment(rawNonce))) throw new FouladError("unauthenticated", "Apple nonce mismatch")
  return {
    provider: "apple", subject: String(c.sub), email: providerEmail(c.email),
    emailVerified: claimTrue(c.email_verified),
    // Apple is authoritative only for its private relay addresses and Apple-owned domains (identity-policy.ts).
    emailAuthoritative: appleEmailAuthoritative(providerEmail(c.email), claimTrue(c.email_verified), claimTrue(c.is_private_email)),
    privateRelay: claimTrue(c.is_private_email) || /@privaterelay\.appleid\.com$/i.test(String(c.email ?? "")), name: fullName ?? null,
  }
}

/**
 * The nonce commitment used for Apple and for Google web clients: lowercase hex SHA-256 of the raw nonce (64 chars).
 * The provider receives (and puts in the token) only the commitment; Core receives the raw nonce. A token alone
 * therefore never reveals the value Core asks for.
 */
export const nonceCommitment = (raw: string) => crypto.createHash("sha256").update(raw, "utf8").digest("hex")

/** The Sedra MCP Google web client (a public id). Always a web audience, so the nonce check is never silently off. */
export const SEDRA_GOOGLE_WEB_CLIENT_ID = "159424665790-ppahc0jvo883a5gf6k11rhd8altb8sl2.apps.googleusercontent.com"

/**
 * Google web clients whose tokens need the hashed nonce: `GOOGLE_WEB_AUDIENCES`, the storefront client
 * (`CUSTOMER_GOOGLE_CLIENT_ID`) and, always, the Sedra MCP web client.
 */
export function googleWebAudiences(): string[] {
  return [...new Set([SEDRA_GOOGLE_WEB_CLIENT_ID, ...list(process.env.GOOGLE_WEB_AUDIENCES), ...list(process.env.CUSTOMER_GOOGLE_CLIENT_ID)])]
}

/**
 * Google ID token. `GOOGLE_AUDIENCES` lists every accepted client (iOS and web); a token's `azp`, when present, must be
 * listed too. Web clients (`googleWebAudiences()`, matched on `aud` or `azp`) use a hash commitment like Apple: the
 * sign-in page gives Google SHA-256(raw nonce) (hex), and the caller sends the RAW nonce here. Web tokens pass through
 * browsers and other services, and their nonce claim is readable, so a copied claim (or no nonce) is refused. The iOS
 * app's own client keeps its behaviour: no nonce, or the nonce claim itself.
 */
export async function verifyGoogle(idToken: string, nonce?: string): Promise<VerifiedIdentity> {
  const audience = list(process.env.GOOGLE_AUDIENCES)
  if (!audience.length) throw new FouladError("conflict", "Google sign-in is not configured (GOOGLE_AUDIENCES)")
  let c: any
  try {
    c = await verifyJwt(idToken, "https://www.googleapis.com/oauth2/v3/certs", { issuer: ["https://accounts.google.com", "accounts.google.com"], audience: audience as [string, ...string[]] })
  } catch (e: any) {
    throw rejectToken("google", "Invalid Google ID token", e)
  }
  // The authorized party (the client the token was issued to) must be one of ours too.
  if (c.azp !== undefined && !audience.includes(String(c.azp))) throw rejectToken("google", "Invalid Google ID token", new Error("azp not allowed"))
  const web = googleWebAudiences()
  const parties = [...(Array.isArray(c.aud) ? c.aud : [c.aud]), c.azp].filter((v) => v !== undefined).map(String)
  const mismatch = () => new FouladError("unauthenticated", "Google nonce mismatch")
  // A wrong-typed nonce (e.g. a number or an object from an unchecked body) is a 401, never a 500.
  if (nonce !== undefined && nonce !== null && typeof nonce !== "string") throw mismatch()
  if (parties.some((p) => web.includes(p))) {
    // Web client: the raw nonce is required and the token must carry its commitment.
    if (typeof nonce !== "string" || nonce.length < 16 || nonce.length > 512) throw mismatch()
    if (typeof c.nonce !== "string" || !safeEqual(c.nonce, nonceCommitment(nonce))) throw mismatch()
  } else if (nonce && (typeof c.nonce !== "string" || !safeEqual(c.nonce, nonce))) {
    throw mismatch()
  }
  const email = providerEmail(c.email)
  const emailVerified = claimTrue(c.email_verified)
  // The verified `sub` is the identity; the email is only a hint for linking, and only when Google is authoritative.
  return { provider: "google", subject: String(c.sub), email, emailVerified, emailAuthoritative: googleEmailAuthoritative(email, emailVerified, c.hd), privateRelay: false, name: c.name ?? null }
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * Log-safe text: control characters, line separators and bidirectional controls (which can reorder what a log viewer
 * shows) become spaces, and the result is at most `max` characters.
 */
export function logSafe(v: unknown, max = 200): string {
  const s = String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
  return s.length > max ? `${s.slice(0, max)}...` : s
}

/**
 * A fixed client message for a rejected provider token. The library's message (it can name the configured audiences
 * or issuers, or quote the token's own `kid`) is logged server-side only, sanitised and truncated; the token itself is
 * never logged.
 */
export function rejectToken(provider: string, message: string, e: unknown): FouladError {
  const err = e as { name?: string; message?: string } | undefined
  console.warn(`[sedra] ${provider} token rejected: ${logSafe(`${err?.name ?? "Error"}: ${err?.message ?? String(e)}`)}`)
  return new FouladError("unauthenticated", message)
}

/**
 * Developer-style sign-in for simulators, CI and production acceptance (see qa-auth.ts):
 * - the development secret (FOULAD_DEV_AUTH_SECRET) only in local development and tests;
 * - the QA secret (production keeps only SEDRA_QA_AUTH_SECRET_SHA256), always restricted.
 */
export { devSecretMatches } from "./qa-auth"

/** The developer sign-in guard: 404 when no test credential is configured here, 401 when wrong. Returns which one. */
export function assertDevSecret(secret: unknown): TestCredential {
  if (!testCredentialsEnabled()) throw new FouladError("not_found", "Not found")
  const kind = testCredential(secret)
  if (!kind) throw new FouladError("unauthenticated", "Invalid developer secret")
  return kind
}

/** QA sign-ins, and every developer sign-in on production, are limited to reserved test identities. */
export const restrictedTestCredential = (kind: TestCredential) => kind === "qa" || devSessionsRestricted()

export function verifyDev(secret: string, email: string): VerifiedIdentity {
  const kind = assertDevSecret(secret)
  const e = String(email).trim().toLowerCase()
  if (!/^[\x21-\x3f\x41-\x7e]+@[\x21-\x3f\x41-\x7e]+\.[\x21-\x3f\x41-\x7e]+$/.test(e)) throw new FouladError("invalid_input", "Valid email required")
  if (restrictedTestCredential(kind) && !isTestEmail(e)) throw new FouladError("forbidden", "Developer sign-in is limited to test accounts", { reason: "test_accounts_only" })
  return { provider: "dev", subject: `dev:${e}`, email: e, emailVerified: true, emailAuthoritative: true, privateRelay: false, credential: kind }
}

/* ---------------- Registered sign-in providers ---------------- */

registerIdentityProvider({
  id: "apple", displayName: "Apple", public: true,
  enabled: () => list(process.env.APPLE_AUDIENCES).length > 0,
  verify: (i: { identity_token: string; nonce: string; full_name?: string }) => verifyApple(i.identity_token, i.nonce, i.full_name),
})
registerIdentityProvider({
  id: "google", displayName: "Google", public: true,
  enabled: () => list(process.env.GOOGLE_AUDIENCES).length > 0,
  verify: (i: { id_token: string; nonce?: string }) => verifyGoogle(i.id_token, i.nonce),
})
registerIdentityProvider({
  id: "dev", displayName: "Developer sign-in", public: false,
  enabled: () => testCredentialsEnabled(),
  verify: async (i: { secret: string; email: string }) => verifyDev(i.secret, i.email),
})

/** Provider-independent sign-in: verify with the provider, link or create the account, issue a session. */
export async function signInWith(container: Container, providerId: string, input: unknown, deviceName?: string) {
  const p = identityProvider(providerId)
  if (!p) throw new FouladError(providerId === "dev" ? "not_found" : "conflict", providerId === "dev" ? "Not found" : `Sign-in with ${providerId} is not configured`)
  const id = await p.verify(input)
  const restricted = id.provider === "dev" && restrictedTestCredential(id.credential ?? "dev")
  // A restricted developer sign-in can only ever reach an account whose own email is a reserved test address,
  // even if a dev identity was linked to another account earlier.
  if (restricted) {
    const [identity] = await container.resolve(APP_ACCESS_MODULE).listAppIdentities({ provider: id.provider, subject: id.subject }, { take: 1 })
    if (identity?.user_id) {
      const [user] = await container.resolve(Modules.USER).listUsers({ id: identity.user_id }, { take: 1 })
      if (!user || !isTestEmail(user.email)) throw new FouladError("forbidden", "Developer sign-in is limited to test accounts", { reason: "test_accounts_only" })
    }
  }
  const userId = await userForIdentity(container, id)
  const qa = id.provider === "dev" && id.credential === "qa"
  if (qa) await auditQaSession(container, userId, "dev", id.email)
  return issueSession(container, userId, qa ? QA_SESSION_PROVIDER : id.provider, deviceName)
}

/** Audit record of a new QA session (tagged ".qa" like every row of the session). */
export async function auditQaSession(container: Container, userId: string, provider: string, email: string | null) {
  await audit(container, { type: "user", id: userId, qaSession: true } as any, null, "auth.qa_session.create", "sensitive", { provider, credential: "qa", email }, { qa_session: true })
}

/**
 * The configured super-admin bootstrap never applies to a QA sign-in, nor (on production) to a reserved test address
 * whatever the provider: production has no test platform administrators.
 */
export function superAdminBootstrapAllowed(id: VerifiedIdentity) {
  if (id.credential === "qa") return false
  if (id.provider === "dev" && devSessionsRestricted()) return false
  if (isProductionRuntime() && isTestEmail(id.email)) return false
  return true
}

/* ---------------- Identity -> user ---------------- */

/** When a proven sign-in last carried the user's own email (ISO time), next to PROVEN_EMAIL_KEY. */
export const PROVEN_EMAIL_AT_KEY = "sedra_email_proven_at"
const PROVEN_AT_REFRESH_MS = 864e5

/** An account counts as created BY a sign-in when its first sign-in row was made within this window of the account. */
const CREATED_BY_SIGN_IN_MS = 60_000

/**
 * Whether this user's own email can be trusted as the person's (returns it lowercased) or not (null). Used before
 * joining an account by email, before listing invitations, and for registration invitations.
 *
 * - Placeholder (`*.invalid`) and non-ASCII addresses: never.
 * - The `sedra_email_proven` metadata marker equals it (written when a proven sign-in carried that address): yes.
 * - One of the user's sign-in rows proves it by the domain rules (identityRowProves; also right for rows written
 *   before this policy, with no data change): yes.
 * - Otherwise it depends on who set the email. An account CREATED BY a sign-in (its first sign-in row dates from the
 *   account's creation) got the address from that sign-in, which proved nothing (before this policy, a third-party
 *   Google or Apple address): no. An account created by a trusted server path (an operator, a Medusa admin
 *   invitation, which needs the emailed invite token, or a seed) has an address an operator assigned: yes. Merchant
 *   users cannot self-register outside these paths.
 */
export async function userEmailProven(container: Container, user: { id: string; email?: string | null; metadata?: any; created_at?: any } | null | undefined) {
  const email = user?.email ? String(user.email).toLowerCase() : null
  if (!email || /\.invalid$/.test(email) || !asciiEmail(email)) return null
  if (String(user!.metadata?.[PROVEN_EMAIL_KEY] ?? "").toLowerCase() === email) return email
  const access = container.resolve(APP_ACCESS_MODULE)
  const rows = await access.listAppIdentities({ user_id: user!.id }, { take: 50 })
  if (rows.some((i: any) => identityRowProves(i, email))) return email
  // Sign-in rows can be unlinked (hard delete), so "created by a sign-in" also looks at the account's sessions, which
  // are only ever revoked, never deleted, and at any audited unlink: an account that has unlinked a sign-in method is
  // judged as created by a sign-in (otherwise unlinking the original row would make a hijacked account look
  // operator-made).
  const [firstSession] = await access.listAppSessions({ user_id: user!.id }, { take: 1, order: { created_at: "ASC" } })
  const times = [...rows, ...(firstSession ? [firstSession] : [])].map((r: any) => (r.created_at ? new Date(r.created_at).getTime() : NaN))
  if (await hasUnlinked(container, user!.id)) return null
  if (!times.length) return email
  const created = user!.created_at ? new Date(user!.created_at).getTime() : NaN
  const known = times.filter((t) => Number.isFinite(t))
  // Unknown timestamps count as "created by a sign-in" (fails closed).
  const bySignIn = !Number.isFinite(created) || known.length < times.length || Math.min(...known) - created <= CREATED_BY_SIGN_IN_MS
  return bySignIn ? null : email
}

/** Whether the user ever unlinked a sign-in method (audited as me.identities.unlink). Fails closed on errors. */
export async function hasUnlinked(container: Container, userId: string) {
  try {
    const [row] = await container.resolve(AGENT_GOVERNANCE_MODULE).listAuditLogs({ actor_id: userId, capability: "me.identities.unlink" }, { take: 1 })
    return !!row
  } catch {
    return true
  }
}

/**
 * Records that a proven sign-in carried this user's own email (the marker userEmailProven reads). Best effort: the
 * marker only ever ADDS proof, so a failed write leaves the account judged by its sign-in rows and never blocks sign-in.
 */
async function markEmailProven(container: Container, userId: string, email: string) {
  try {
    const [u] = await container.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
    if (!u || String(u.email ?? "").toLowerCase() !== email) return
    // The time of this proof is kept too (refreshed at most daily), for proof-recency checks such as auto-accepting
    // invitations outside sign-in (provenRecently).
    const at = Date.parse(String(u.metadata?.[PROVEN_EMAIL_AT_KEY] ?? ""))
    if (u.metadata?.[PROVEN_EMAIL_KEY] === email && Number.isFinite(at) && Date.now() - at < PROVEN_AT_REFRESH_MS) return
    await updateUsersWorkflow(container).run({ input: { updates: [{ id: userId, metadata: { ...(u.metadata ?? {}), [PROVEN_EMAIL_KEY]: email, [PROVEN_EMAIL_AT_KEY]: new Date().toISOString() } }] } as any })
  } catch (e: any) {
    console.warn(`[sedra] proven-email marker not written: ${e?.name ?? "Error"}`)
  }
}

export async function userForIdentity(container: Container, id: VerifiedIdentity) {
  const access = container.resolve(APP_ACCESS_MODULE)
  const users = container.resolve(Modules.USER)
  const proven = emailProven(id)
  let [identity] = await access.listAppIdentities({ provider: id.provider, subject: id.subject }, { take: 1 })
  let userId: string | undefined = identity?.user_id
  if (!userId) {
    // Join an existing account only by a provider-verified ASCII email (compared case-insensitively).
    if (id.email && id.emailVerified && asciiEmail(id.email)) {
      const [existing] = await users.listUsers({ email: { $ilike: ilikeExact(id.email) } }, { take: 1 })
      if (existing) {
        // 1. This sign-in's email must be proven (Google: Gmail or Workspace with a matching `hd`; Apple: relay or
        //    Apple domains). Checked first, so a platform administrator's account answers like any other.
        if (!proven) throw linkRequired(id.provider)
        // 2. Never merge a new sign-in into a privileged account automatically: platform administrators link
        //    additional methods from My Profile (proof of both identities). Configured super admins are exempt.
        const configured = list(process.env.FOULAD_SUPERADMIN_EMAILS).map((e) => e.toLowerCase()).includes(id.email)
        if (!configured && (await container.resolve(TENANT_MODULE).listPlatformAdmins({ user_id: existing.id })).length) throw adminLinkRequired()
        // 3. The account's OWN email must be proven too. An account created with an address its creator never
        //    proved (before this policy, a third-party Google or Apple address) is never joined by the real owner's
        //    sign-in: that would hand them an account someone else controls. No link, no second account.
        if (!(await userEmailProven(container, existing))) throw linkRequired(id.provider)
        userId = existing.id
      }
    }
    if (!userId) {
      const [first, ...rest] = (id.name ?? "").split(" ")
      // Only a proven email becomes the account's email. A verified but non-authoritative one (a Google account on a
      // third-party address) stays on the identity only, so it can never be found by email later (email-code sign-in,
      // invitations, the super-admin list) and the address's real owner gets their own account.
      const email = proven ? id.email! : `${id.provider}.${crypto.createHash("sha256").update(id.subject).digest("hex").slice(0, 16)}@users.sedra.invalid`
      const { result } = await createUsersWorkflow(container).run({ input: { users: [{ email, first_name: first || null, last_name: rest.join(" ") || null, ...(proven ? { metadata: { [PROVEN_EMAIL_KEY]: email } } : {}) }] } as any })
      userId = result[0].id
    }
    identity = await access.createAppIdentities({ provider: id.provider, subject: id.subject, email: id.email, email_verified: proven, is_private_relay: id.privateRelay, user_id: userId, display_name: id.name ?? null })
  }
  await access.updateAppIdentities({ id: identity.id, last_login_at: new Date(), ...(id.email ? { email: id.email, email_verified: proven } : {}) })
  if (proven) await markEmailProven(container, userId!, id.email!)

  // Super-admin bootstrap from configuration (never from client input), only for a proven email.
  if (superAdminBootstrapAllowed(id) && proven && list(process.env.FOULAD_SUPERADMIN_EMAILS).map((e) => e.toLowerCase()).includes(id.email!)) {
    const tenants = container.resolve(TENANT_MODULE)
    if (!(await tenants.listPlatformAdmins({ user_id: userId })).length) await tenants.createPlatformAdmins({ user_id: userId })
  }
  // Auto-accept pending invitations addressed to this proven email. Anyone else redeems the invitation code.
  // QA scope (qa-scope.ts): a developer/QA sign-in or a flagged test identity joins QA businesses only; any other
  // invitation addressed to it is skipped (audited) and stays pending, never accepted.
  if (proven) {
    const invites = await access.listInvitations({ email: id.email, status: "pending" }, { take: 50 })
    // A QA sign-in accepts as a QA session (never a platform admin), so the permanent-QA-business revoke rule applies.
    const actor: Actor | undefined = id.credential === "qa" ? { type: "user", id: userId!, scopes: "*", platformAdmin: false, memberships: {}, qaSession: true } : undefined
    const qaIdentity = id.provider === "dev" || (await hasTestIdentityFlag(container, userId!).catch(() => true)) // fail closed: a lookup error skips (never accepts)
    const { accept } = await partitionInvitationsForQaIdentity(container, userId!, qaIdentity, invites)
    for (const inv of accept) await acceptInvitation(container, inv, userId!, actor)
  }
  return userId!
}

/** `actor` is who accepts (a QA session's demotion keeps others' AI connections on a permanent QA business). */
export async function acceptInvitation(container: Container, inv: any, userId: string, actor?: Actor) {
  const access = container.resolve(APP_ACCESS_MODULE)
  const tenants = container.resolve(TENANT_MODULE)
  if (inv.status !== "pending") throw new FouladError("conflict", `Invitation is ${inv.status}`, { reason: inv.status === "accepted" && inv.accepted_by === userId ? "invitation_already_redeemed" : `invitation_${inv.status === "accepted" ? "used" : inv.status}` })
  if (new Date(inv.expires_at).getTime() < Date.now()) {
    await access.updateInvitations({ id: inv.id, status: "expired" })
    throw new FouladError("conflict", "Invitation expired", { reason: "invitation_expired" })
  }
  const [existing] = await tenants.listTenantMembers({ tenant_id: inv.tenant_id, actor_type: "user", actor_id: userId }, { take: 1 })
  if (!existing && !inv.vendor_id) {
    // Plan limit at acceptance too (this invitation is already counted as pending, so check members only).
    const u = await staffUsage(container, inv.tenant_id)
    await assertWithinLimit(container, inv.tenant_id, "staff", u.members)
  }
  if (existing) {
    // Under the per-business owner lock (tenant-owner-lock.ts) the seat is read again and the last-owner rule re-checked, so an
    // acceptance racing an account deletion or another demotion can never leave the business or vendor without an owner.
    const previousRole = await withTenantOwnerLock(container, [inv.tenant_id], async () => {
      await assertAccountActive(container, userId)
      const [seat] = await tenants.listTenantMembers({ tenant_id: inv.tenant_id, actor_type: "user", actor_id: userId }, { take: 1 })
      if (!seat) throw new FouladError("conflict", "Your access to this business changed. Ask for a new invitation.", { reason: "membership_changed" })
      // Every other role change keeps one owner; an invitation must not demote the last one either (nor move it to a vendor seat).
      const leavesKind = seat.role === "owner" && (inv.role !== "owner" || (inv.vendor_id ?? null) !== (seat.vendor_id ?? null))
      if (leavesKind && await isOnlyOwnerOfKind(tenants, seat, container)) throw new FouladError("conflict", "The last owner cannot be demoted. Make someone else an owner first.", { reason: "last_owner" })
      await tenants.updateTenantMembers({ id: seat.id, role: inv.role, vendor_id: inv.vendor_id ?? null })
      return seat.role as string
    }, { userIds: [userId] })
    // An invitation that takes an owner down to another role also ends the AI connections they authorized here.
    const { losesAuthorizerRight, revokeConnectionsAuthorizedBy } = require("./ai-connections")
    if (losesAuthorizerRight(previousRole, { role: inv.role })) await revokeConnectionsAuthorizedBy(container, inv.tenant_id, userId, "owner_role_removed", actor)
  }
  else {
    // Seating a new member runs under the person's account lock and re-checks the deletion marker inside it: an acceptance racing an
    // account deletion either happens before the marker (and the deletion removes the seat) or is refused.
    await withTenantOwnerLock(container, [], async () => {
      await assertAccountActive(container, userId)
      await tenants.createTenantMembers({ tenant_id: inv.tenant_id, actor_type: "user", actor_id: userId, role: inv.role, vendor_id: inv.vendor_id ?? null })
    }, { userIds: [userId] })
  }
  await access.updateInvitations({ id: inv.id, status: "accepted", accepted_by: userId, accepted_at: new Date() })
  return { tenant_id: inv.tenant_id, vendor_id: inv.vendor_id, role: inv.role }
}

export async function redeemInvitationCode(container: Container, code: string, userId: string, actor?: Actor) {
  const [inv] = await container.resolve(APP_ACCESS_MODULE).listInvitations({ code_hash: hashInviteCode(code) }, { take: 1 })
  if (!inv) throw new FouladError("not_found", "Invalid invitation code", { reason: "invalid_code" })
  // QA scope: a test identity redeems codes into QA businesses only.
  await assertQaActorMayAct(container, actor ?? { type: "user", id: userId, scopes: "*", platformAdmin: false, memberships: {} }, inv.tenant_id, "invitations.accept")
  return acceptInvitation(container, inv, userId, actor)
}

/* ---------------- Email-bound invitations for a signed-in person ---------------- */

/** "No invitation to accept" is remembered per person for this long, so /me and refresh stay cheap. */
export const INVITES_NONE_TTL_S = 60
/**
 * A proving sign-in must be this recent for an invitation to be accepted outside sign-in: the invitation lifetime.
 * A refresh token lives 60 days, and a work address can change hands within that time (ADR 0017).
 */
export const RECENT_PROOF_MS = 7 * 864e5
const invitesNoneKey = (userId: string) => `sedra:invites:none:${userId}`
const invitesLockKey = (userId: string) => `invites:auto:${userId}`

/**
 * Clears the "no invitation" marker of every account with this email (a new invitation was just addressed to it).
 * Taken under the same per-person lock as the check, so a check that read the invitations before this one existed
 * can never write its marker after this clear.
 */
export async function forgetNoPendingInvitations(container: Container, email: string | null | undefined) {
  if (!email) return
  try {
    const users = await container.resolve(Modules.USER).listUsers({ email: { $ilike: ilikeExact(String(email).toLowerCase()) } }, { take: 5 })
    for (const u of users) await withLock(container, invitesLockKey(u.id), () => kvDel(container, invitesNoneKey(u.id)))
  } catch (e: any) {
    // Best effort: the marker expires on its own within INVITES_NONE_TTL_S.
    console.warn(`[sedra] invitation cache not cleared: ${logSafe(e?.name ?? "Error", 64)}`)
  }
}

/**
 * Whether a sign-in that PROVED this email happened within RECENT_PROOF_MS. Judged by the policy, never by a stored
 * email_verified flag (an Apple row keeps an old flag when later Apple sign-ins omit the email, while last_login_at
 * still moves):
 * - a Google, Apple or email-code sign-in row for this address, used that recently, that the policy says proves it
 *   (identityRowProves: email codes; Google for Gmail; Apple for relay and Apple domains). Developer rows never count;
 * - or the proof time markEmailProven records at a sign-in that proved the address by the full policy (this is how
 *   Google Workspace addresses count: `hd` is checked at sign-in and never stored on the row).
 */
async function recentlyProven(container: Container, user: { id: string; metadata?: any }, email: string) {
  const since = Date.now() - RECENT_PROOF_MS
  const at = Date.parse(String(user.metadata?.[PROVEN_EMAIL_AT_KEY] ?? ""))
  if (String(user.metadata?.[PROVEN_EMAIL_KEY] ?? "").toLowerCase() === email && Number.isFinite(at) && at >= since && at <= Date.now() + 60_000) return true
  const rows = await container.resolve(APP_ACCESS_MODULE).listAppIdentities({ user_id: user.id }, { take: 50 })
  return rows.some((r: any) => ["google", "apple", "email"].includes(r.provider) && identityRowProves(r, email)
    && r.last_login_at && new Date(r.last_login_at).getTime() >= since)
}

/**
 * Accepts pending, unexpired invitations addressed to the signed-in person's OWN email, on session refresh and on
 * /me, so a new invitation does not wait for the next provider sign-in. The policy is the sign-in one, tightened:
 * - the user's email must be proven (userEmailProven) AND proven by a sign-in within RECENT_PROOF_MS, judged by the
 *   policy (recentlyProven), not by stored flags; an older proof leaves the invitation pending (sign-in and the code
 *   still work). Placeholder (@users.sedra.invalid) and unproven addresses never accept anything;
 * - the invitation's email equals the user's email, compared case-insensitively;
 * - a business the person already belongs to is left alone (no role change: that is what redeeming a code is for);
 * - several invitations to one business: only the most recent is accepted, the others stay pending;
 * - QA sessions, developer sessions and test identities never accept on this path (QA scope: they join QA businesses
 *   only, through the sign-in path or a code, where the QA scope guard applies);
 * - one audit row (team.invitations.accept, via "session_refresh" or "me") per acceptance.
 * Serialized per person (withLock) and re-read under the lock, so concurrent calls never accept twice. A result with
 * nothing accepted is cached for INVITES_NONE_TTL_S, written under the same lock that invitation creation takes to
 * clear it. Never throws: returns the businesses joined.
 */
export async function acceptPendingInvitationsForUser(container: Container, userId: string, o: { via: "session_refresh" | "me"; actor?: Actor; qaSession?: boolean; testConfined?: boolean; lockTimeoutS?: number }): Promise<Array<{ tenant_id: string; vendor_id: string | null; role: string }>> {
  try {
    if (o.qaSession || o.testConfined || o.actor?.qaSession || o.actor?.testConfined) return []
    if (await kvGet(container, invitesNoneKey(userId))) return []
    return await withLock(container, invitesLockKey(userId), async () => {
      const joined = await acceptLocked(container, userId, o)
      if (!joined.length) await kvSet(container, invitesNoneKey(userId), 1, INVITES_NONE_TTL_S)
      return joined
    }, o.lockTimeoutS)
  } catch (e: any) {
    console.warn(`[sedra] pending invitations not checked: ${logSafe(e?.name ?? "Error", 64)}`)
    return []
  }
}

async function acceptLocked(container: Container, userId: string, o: { via: "session_refresh" | "me"; actor?: Actor }) {
  const out: Array<{ tenant_id: string; vendor_id: string | null; role: string }> = []
  const [u] = await container.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
  if (!u || u.metadata?.[TEST_IDENTITY_FLAG] === true) return out
  const email = await userEmailProven(container, u)
  if (!email) return out
  const access = container.resolve(APP_ACCESS_MODULE)
  const live = (await access.listInvitations({ email: { $ilike: ilikeExact(email) }, status: "pending" }, { take: 50 }))
    .filter((i: any) => String(i.email ?? "").toLowerCase() === email && new Date(i.expires_at).getTime() > Date.now())
  if (!live.length) return out
  if (!(await recentlyProven(container, u, email))) return out
  // Most recent first (then id, for a deterministic choice); one invitation per business.
  const t = (i: any) => (i.created_at ? new Date(i.created_at).getTime() : 0)
  live.sort((a: any, b: any) => t(b) - t(a) || String(b.id).localeCompare(String(a.id)))
  const members = await container.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: [...new Set(live.map((i: any) => i.tenant_id))], actor_type: "user", actor_id: userId }, { take: live.length })
  const seen = new Set(members.map((m: any) => m.tenant_id))
  const actor: Actor = o.actor ?? { type: "user", id: userId, scopes: "*", platformAdmin: false, memberships: {} }
  for (const inv of live) {
    if (seen.has(inv.tenant_id)) continue
    seen.add(inv.tenant_id)
    try {
      const r = await acceptInvitation(container, inv, userId, actor)
      out.push({ tenant_id: r.tenant_id, vendor_id: r.vendor_id ?? null, role: r.role })
      await audit(container, actor, inv.tenant_id, "team.invitations.accept", "write", { invitation_id: inv.id, via: o.via, email_bound: true }, { tenant_id: r.tenant_id, vendor_id: r.vendor_id ?? null, role: r.role })
    } catch (e: any) {
      // e.g. the business's staff limit: the invitation stays pending and the person can still redeem the code.
      console.warn(`[sedra] invitation ${logSafe(inv.id, 64)} not auto-accepted: ${logSafe(e?.details?.reason ?? e?.name ?? "Error", 64)}`)
    }
  }
  return out
}

/* ---------------- Sessions ---------------- */

function signingKey() {
  if (process.env.APP_JWT_SECRET) return process.env.APP_JWT_SECRET
  const base = process.env.JWT_SECRET ?? "dev-only-jwt_secret"
  return crypto.createHmac("sha256", base).update("foulad-app-session").digest("hex")
}
const sha = (v: string) => crypto.createHash("sha256").update(v).digest("hex")

export async function issueSession(container: Container, userId: string, provider: Provider, deviceName?: string) {
  // QA and developer sessions exist only for test identities: record the authoritative flag on the person, so their
  // activity is attributed to QA in platform metrics even where no test business is involved.
  if (provider === QA_SESSION_PROVIDER || provider === "dev") await markTestIdentity(container, userId)
  const refresh = `fos_rt_${crypto.randomBytes(32).toString("base64url")}`
  const session = await container.resolve(APP_ACCESS_MODULE).createAppSessions({
    user_id: userId, refresh_hash: sha(refresh), expires_at: new Date(Date.now() + REFRESH_TTL_MS), provider, device_name: deviceName?.slice(0, 80) ?? null, last_used_at: new Date(),
  })
  return tokensFor(userId, session.id, refresh)
}

function tokensFor(userId: string, sessionId: string, refresh: string) {
  const access_token = jwt.sign({ sub: userId, sid: sessionId, typ: "foulad_app" }, signingKey(), { algorithm: "HS256", expiresIn: ACCESS_TTL_S, issuer: "foulad-os", audience: "foulad-app" })
  return { access_token, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh }
}

/** Refresh-token rotation with reuse detection: presenting an already-rotated token revokes the session. */
export async function refreshSession(container: Container, refresh: string) {
  const access = container.resolve(APP_ACCESS_MODULE)
  const [s] = await access.listAppSessions({ refresh_hash: sha(String(refresh)) }, { take: 1 })
  if (!s) {
    throw new FouladError("unauthenticated", "Invalid refresh token")
  }
  if (s.revoked_at || new Date(s.expires_at).getTime() < Date.now()) throw new FouladError("unauthenticated", "Session expired")
  await assertAccountActive(container, s.user_id)
  const next = `fos_rt_${crypto.randomBytes(32).toString("base64url")}`
  await access.updateAppSessions({ id: s.id, refresh_hash: sha(next), last_used_at: new Date() })
  // Remember the rotated-out token to detect reuse.
  await access.createAppSessions({ user_id: s.user_id, refresh_hash: sha(String(refresh)), expires_at: s.expires_at, revoked_at: new Date(), provider: `rotated:${s.id}` })
  // Invitations addressed to this person's proven email since they signed in (never for QA or developer sessions).
  // Fire-and-forget: the refresh never waits for it (it never throws, and logs its own failures); /me does the same
  // work synchronously, so the app still sees the business on its next /me.
  void acceptPendingInvitationsForUser(container, s.user_id, { via: "session_refresh", qaSession: s.provider === QA_SESSION_PROVIDER, testConfined: s.provider === "dev", lockTimeoutS: 1 })
  return tokensFor(s.user_id, s.id, next)
}

export async function detectReuse(container: Container, refresh: string) {
  const access = container.resolve(APP_ACCESS_MODULE)
  const [old] = await access.listAppSessions({ refresh_hash: sha(String(refresh)) }, { take: 1 })
  if (old?.revoked_at && String(old.provider).startsWith("rotated:")) {
    const sid = String(old.provider).slice(8)
    await access.updateAppSessions({ id: sid, revoked_at: new Date() })
    await disablePushForSessions(container, [sid])
    await endActAsGrantsForSessions(container, [sid], String(old.user_id ?? "system"))
    return true
  }
  return false
}

export async function revokeSession(container: Container, sessionId: string) {
  await container.resolve(APP_ACCESS_MODULE).updateAppSessions({ id: sessionId, revoked_at: new Date() })
  await disablePushForSessions(container, [sessionId])
}

/** Validates the Bearer access token and the live session; returns the full actor. */
export async function appActor(container: Container, authorization?: string, opts: { allowDeleted?: boolean } = {}) {
  const token = authorization?.replace(/^Bearer\s+/i, "")
  if (!token) throw new FouladError("unauthenticated", "Sign in required")
  // ADR 0015: API and AI connection credentials never use the Sedra app API (403 on every app route).
  if (/^(fos|sdr)_(ai|int)_/.test(token.trim())) throw new FouladError("forbidden", "API and AI connection credentials cannot use the Sedra app API", { reason: "api_credential_not_allowed" })
  let claims: any
  try {
    claims = jwt.verify(token, signingKey(), { algorithms: ["HS256"], issuer: "foulad-os", audience: "foulad-app" })
  } catch {
    throw new FouladError("unauthenticated", "Session expired or invalid")
  }
  const [s] = await container.resolve(APP_ACCESS_MODULE).listAppSessions({ id: claims.sid }, { take: 1 })
  if (!s || s.revoked_at || s.user_id !== claims.sub) throw new FouladError("unauthenticated", "Session revoked")
  // An account that is being deleted (marker written first, account-deleted.ts) is signed out of everything except its own deletion retry.
  if (!opts.allowDeleted) await assertAccountActive(container, claims.sub)
  const actor = await actorFromUser(container, claims.sub)
  // QA sessions are confined everywhere; developer sessions wherever developer sessions are restricted.
  if (s.provider === QA_SESSION_PROVIDER) return { actor: { ...(await confineToTestBusinesses(container, actor)), qaSession: true, qaSessionId: s.id }, sessionId: s.id }
  if (s.provider === "dev" && devSessionsRestricted()) return { actor: { ...(await confineToTestBusinesses(container, actor)), devSession: true }, sessionId: s.id }
  return { actor: s.provider === "dev" ? { ...actor, devSession: true } : actor, sessionId: s.id }
}

/**
 * Production developer sessions and QA sessions: never platform admin, and only QA-business memberships (qa-scope.ts:
 * a permanent QA business, or a flagged business a QA identity created through onboarding). A business that is merely
 * flagged test_business, or has a qa- handle, is not enough: noqat and arab-backup were reachable that way.
 */
export async function confineToTestBusinesses(container: Container, actor: any) {
  const ids = Object.keys(actor.memberships ?? {})
  const tenants = ids.length ? await container.resolve(TENANT_MODULE).listTenants({ id: ids }, { take: ids.length }) : []
  const allowed = new Set(tenants.filter((t: any) => isQaScopedBusiness(t)).map((t: any) => t.id))
  const keep = (o: Record<string, any> = {}) => Object.fromEntries(Object.entries(o).filter(([k]) => allowed.has(k)))
  return { ...actor, platformAdmin: false, memberships: keep(actor.memberships), vendorScopes: keep(actor.vendorScopes), testConfined: true }
}
