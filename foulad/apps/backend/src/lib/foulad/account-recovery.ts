import crypto from "crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { isQaOAuthProvider } from "./qa-auth"
import { customerAuthTime, customerEmailProven, methodEmailProven, requireRecentCustomerSignIn, TOKENS_VALID_AFTER } from "./customer-auth"
import { asciiEmail, ilikeExact } from "./identity-policy"
import { sendEmail } from "./email"
import { isProductionRuntime } from "./runtime-env"
import type { Actor } from "./authz"

/**
 * Support-led email recovery for shopper accounts (ADR 0017, owner decision 2026-11-30).
 *
 * A contested address is held by a registered account whose own email nobody proved (a stock email-and-password
 * registration); the person who proves the address has their own account with a placeholder email (the sign-in
 * reported `email_conflict: true`). Recovery moves the address to the claimant:
 *
 * 1. Proof (claimant, self-service): signed in NOW (auth_time within 10 minutes) with a method that proves the address
 *    (an email code, or an authoritative Google/Apple sign-in). They receive a one-time proof code (15 minutes).
 *    A matching email alone never suffices, and nobody can create the proof for them.
 * 2. Preview, then recovery (platform administrator, a person in a signed-in app session; never API credentials or
 *    MCP): the code and a reason. The preview lists what would change (method kinds only, no personal data) and keeps
 *    the code; `confirm: true` uses it once. Every condition is checked again.
 *
 * Never for a holder that has a VERIFIED Google or Apple method for the address (even one stored before
 * `email_authoritative` existed, such as a Google Workspace account) or a verified phone: that is a real person who
 * needs a human conversation, not a transfer (owner requirement: do not disrupt legitimate users).
 *
 * Effect: the holder's address becomes a placeholder (nothing else changes; no deletion, no merge, no order moves).
 * The holder's email-and-password methods for the address are removed and the holder's customer tokens revoked
 * (server-only marker on its auth identities). The claimant's placeholder becomes the proven address. The audit row
 * is written FIRST (the recovery aborts if it cannot be written); the claimant is emailed and the holder sees an
 * in-account notice.
 */

const C = ContainerRegistrationKeys
const PROOF_TTL_S = 15 * 60
export const hash12 = (id: string) => crypto.createHash("sha256").update(String(id)).digest("hex").slice(0, 12)
const sha = (v: string) => crypto.createHash("sha256").update(v).digest("hex")
const pg = (c: any) => c.resolve(C.PG_CONNECTION)

/* ------------------------------------------------ proof codes: shared cache, atomic single use, no fallback in production */

const memory = new Map<string, { v: string; exp: number }>()
const unavailable = () => new FouladError("unavailable", "Recovery is temporarily unavailable. Try again shortly.", { reason: "store_unavailable" })
/**
 * Production needs the shared Redis cache and locking (medusa-config.ts uses them only when REDIS_URL is set; without
 * it Medusa silently falls back to per-process in-memory modules, which would make the code neither shared nor
 * atomic across instances). Recovery refuses with 503 in that case.
 */
function assertSharedStore() {
  if (isProductionRuntime() && !String(process.env.REDIS_URL ?? "").trim()) throw unavailable()
}
const cacheOf = (c: any) => { try { const m = c.resolve(Modules.CACHE); return m && typeof m.get === "function" ? m : null } catch { return null } }
const lockingOf = (c: any) => { try { const m = c.resolve(Modules.LOCKING); return m && typeof m.execute === "function" ? m : null } catch { return null } }

async function put(c: any, key: string, value: any) {
  assertSharedStore()
  const cache = cacheOf(c)
  if (cache) { try { await cache.set(key, value, PROOF_TTL_S); return } catch { if (isProductionRuntime()) throw unavailable() } }
  else if (isProductionRuntime()) throw unavailable()
  memory.set(key, { v: JSON.stringify(value), exp: Date.now() + PROOF_TTL_S * 1000 })
}
async function peek(c: any, key: string) {
  assertSharedStore()
  const cache = cacheOf(c)
  if (cache) { try { const v = await cache.get(key); if (v) return v } catch { if (isProductionRuntime()) throw unavailable() } }
  else if (isProductionRuntime()) throw unavailable()
  const m = memory.get(key)
  return m && m.exp > Date.now() ? JSON.parse(m.v) : null
}
const localLocks = new Map<string, Promise<unknown>>()
async function withLock<T>(c: any, key: string, job: () => Promise<T>): Promise<T> {
  assertSharedStore()
  const locking = lockingOf(c)
  if (locking) return locking.execute(`sedra:${key}`, job, { timeout: 10 })
  if (isProductionRuntime()) throw unavailable()
  const prev = localLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>((r) => (release = r))
  localLocks.set(key, prev.then(() => mine))
  await prev
  try { return await job() } finally { release() }
}
/** Atomic take: under a lock, the first caller gets the value and removes it; later callers get null. */
async function takeOnce(c: any, key: string) {
  return withLock(c, `recovery:${key}`, async () => {
    const v = await peek(c, key)
    if (!v) return null
    const cache = cacheOf(c)
    if (cache) { try { await cache.invalidate(key) } catch { if (isProductionRuntime()) throw unavailable() } }
    memory.delete(key)
    return v
  })
}

/* ------------------------------------------------ helpers */

async function methodsOf(c: any, customerId: string) {
  const { rows } = await pg(c).raw(
    `select pi.id, pi.provider, pi.entity_id, pi.user_metadata, ai.id as auth_identity_id, ai.app_metadata from auth_identity ai
       join provider_identity pi on pi.auth_identity_id = ai.id and pi.deleted_at is null
      where ai.deleted_at is null and ai.app_metadata->>'customer_id' = ?`, [customerId])
  return rows as any[]
}
const methodEmail = (r: any) => String(r.provider === "sedra_email" || r.provider === "emailpass" ? r.entity_id : r.user_metadata?.email ?? "").toLowerCase()
const proves = (r: any, email: string) => !isQaOAuthProvider(r.provider) && methodEmail(r) === email && (r.provider === "sedra_email" || methodEmailProven(r))
/** Explicitly unverified (false or "false"). A missing flag (older rows) is NOT unverified: missing means protected. */
const explicitlyUnverified = (r: any) => r.user_metadata?.email_verified === false || r.user_metadata?.email_verified === "false"
/** A holder method that marks a real person: Google/Apple for this address unless explicitly unverified, or any phone. */
const protectedMethod = (r: any, email: string) =>
  r.provider === "sedra_phone" || ((r.provider === "sedra_google" || r.provider === "sedra_apple") && methodEmail(r) === email && !explicitlyUnverified(r))
/** Holder methods the recovery removes: email-and-password, or a provider method explicitly unverified, for the address. */
const removable = (r: any, email: string) => methodEmail(r) === email && (r.provider === "emailpass" || ((r.provider === "sedra_google" || r.provider === "sedra_apple") && explicitlyUnverified(r)))
const kinds = (rows: any[]) => [...new Set(rows.map((r) => String(r.provider).replace(/^sedra_/, "")))].sort()

/** The registered account holding `email` whose own email is unproven (the holder), or null. */
async function unprovenHolder(c: any, email: string, exceptId: string) {
  const rows = await c.resolve(Modules.CUSTOMER).listCustomers({ email: { $ilike: ilikeExact(email) }, has_account: true }, { take: 5 })
  for (const cu of rows) if (cu.id !== exceptId && !(await customerEmailProven(c, cu))) return cu
  return null
}

/* ------------------------------------------------ step 1: the claimant's proof */

export async function createRecoveryProof(c: any, customerId: string, authContext: { auth_identity_id?: string } | undefined, authorization?: string) {
  requireRecentCustomerSignIn(authorization)
  // The method used for THIS sign-in (the token's auth identity and provider), not merely any linked method.
  const mine = await methodsOf(c, customerId)
  const token = String(authorization ?? "").replace(/^Bearer\s+/i, "")
  const claims: any = (() => { try { return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) } catch { return {} } })()
  const used = mine.find((r) => r.auth_identity_id === (authContext?.auth_identity_id ?? claims.auth_identity_id) && r.provider === claims.auth_provider)
  const email = used ? methodEmail(used) : ""
  if (!used || !asciiEmail(email) || !proves(used, email)) {
    throw new FouladError("forbidden", "Sign in again with a method that proves the email address (an email code, or Google or Apple with that address)", { reason: "proof_method_required" })
  }
  const [me] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
  if (!me || !/\.invalid$/i.test(String(me.email ?? ""))) throw new FouladError("conflict", "This account already has its email address", { reason: "nothing_to_recover" })
  const holder = await unprovenHolder(c, email, customerId)
  if (!holder) throw new FouladError("conflict", "No other account holds this email address without proof", { reason: "nothing_to_recover" })
  if ((await methodsOf(c, holder.id)).some((r) => protectedMethod(r, email))) throw protectedHolder()
  const code = `sdr_rcv_${crypto.randomBytes(18).toString("base64url")}`
  await put(c, `sedra:recovery:${sha(code)}`, { claimant_id: customerId, holder_id: holder.id, email, method: used.provider, auth_time: customerAuthTime(authorization), issued_at: Date.now() })
  await auditRow(c, { type: "customer", id: customerId }, "customer.email_recovery.proof", "success", { method: used.provider }, { claimant: hash12(customerId), holder: hash12(holder.id) })
  return { proof_code: code, expires_in: PROOF_TTL_S, note: "Give this code to Sedra support. It works once, for 15 minutes." }
}
const protectedHolder = () => new FouladError("conflict", "The other account has a verified sign-in method for this address. Sedra support handles this case by contacting both people; it is not recovered automatically.", { reason: "holder_verified" })

/* ------------------------------------------------ step 2: preview and recovery (platform administrator) */

async function plan(c: any, p: any) {
  const customers = c.resolve(Modules.CUSTOMER)
  const [claimant] = await customers.listCustomers({ id: p.claimant_id }, { take: 1 })
  const [holder] = await customers.listCustomers({ id: p.holder_id }, { take: 1 })
  if (!claimant || !holder) throw new FouladError("not_found", "An account in this recovery no longer exists")
  const claimantMethods = await methodsOf(c, claimant.id)
  const holderMethods = await methodsOf(c, holder.id)
  // Re-check everything at this moment.
  if (!claimantMethods.some((r) => r.provider === p.method && proves(r, p.email))) throw new FouladError("conflict", "The claimant's proving sign-in method is gone", { reason: "proof_required" })
  if (!/\.invalid$/i.test(String(claimant.email ?? ""))) throw new FouladError("conflict", "The claimant's account already has an email address", { reason: "nothing_to_recover" })
  if (String(holder.email ?? "").toLowerCase() !== p.email || (await customerEmailProven(c, holder))) throw new FouladError("conflict", "The other account no longer holds this address without proof", { reason: "nothing_to_recover" })
  if (holderMethods.some((r) => protectedMethod(r, p.email))) throw protectedHolder()
  const remove = holderMethods.filter((r) => removable(r, p.email))
  return { claimant, holder, claimantMethods, holderMethods, remove }
}

/**
 * Without `confirm`: a preview (method kinds only, no personal data); the proof code stays valid.
 * With `confirm: true`: the recovery. The audit row is written first; the code is used once.
 */
export async function recoverCustomerEmail(c: any, admin: Actor, proofCode: string, reason: string, confirm = false) {
  if (!admin.platformAdmin || admin.type !== "user" || (admin as any).qaSession || (admin as any).testConfined) throw new FouladError("forbidden", "Platform administrators only")
  const key = `sedra:recovery:${sha(String(proofCode))}`
  const proofRequired = () => new FouladError("forbidden", "The proof code is invalid, expired or already used. The customer must sign in again and create a new one.", { reason: "proof_required" })
  const p = await peek(c, key)
  if (!p) throw proofRequired()
  const x = await plan(c, p)
  const summary = {
    claimant: hash12(x.claimant.id), holder: hash12(x.holder.id), proof_method: p.method,
    claimant_methods: kinds(x.claimantMethods), holder_methods: kinds(x.holderMethods),
    methods_to_remove: kinds(x.remove), sessions_to_revoke: x.holderMethods.length > 0,
  }
  if (!confirm) return { preview: true, ...summary, next: "Repeat with confirm: true to recover." }

  // Audit first: no recovery without its record.
  const at = new Date().toISOString()
  const audited = await auditRow(c, admin, "admin.customers.email_recovery", "success", { reason: String(reason).slice(0, 500), proof_method: p.method }, { ...summary, at }, true)
  if (!audited) throw new FouladError("unavailable", "The recovery could not be recorded, so nothing was changed. Try again shortly.", { reason: "audit_unavailable" })
  if (!(await takeOnce(c, key))) {
    await auditRow(c, admin, "admin.customers.email_recovery", "failed", { proof_method: p.method }, { ...summary, error: "proof_already_used" })
    throw proofRequired()
  }
  const customers = c.resolve(Modules.CUSTOMER)
  const auth = c.resolve(Modules.AUTH)
  const placeholder = `recovered.${sha(x.holder.id).slice(0, 16)}@customers.sedra.invalid`
  const holderBefore = { email: x.holder.email, metadata: structuredClone(x.holder.metadata ?? {}) }
  try {
    // 1. Free the address (unique (email, has_account) index), 2. give it to the claimant; a failure in 2 puts the
    //    holder's address back. The holder's methods and sessions are touched only after both succeeded.
    await customers.updateCustomers(x.holder.id, { email: placeholder, metadata: { ...holderBefore.metadata, sedra_account_notice: { kind: "email_recovered", at } } })
    try {
      const { sedra_email_conflict: _x, ...rest } = x.claimant.metadata ?? {}
      await customers.updateCustomers(x.claimant.id, { email: p.email, metadata: { ...rest, sedra_email_recovered_at: at } })
    } catch (e) {
      await customers.updateCustomers(x.holder.id, holderBefore)
      throw e
    }
    // 3. Remove the holder's methods for the address; revoke the holder's tokens on every remaining auth identity.
    for (const r of x.remove) {
      const siblings = x.holderMethods.filter((y) => y.auth_identity_id === r.auth_identity_id)
      if (siblings.every((y) => x.remove.includes(y))) await auth.deleteAuthIdentities([r.auth_identity_id])
      else await auth.deleteProviderIdentities([r.id])
    }
    const after = Math.floor(Date.now() / 1000)
    const removedAi = new Set(x.remove.filter((r) => x.holderMethods.filter((y) => y.auth_identity_id === r.auth_identity_id).every((y) => x.remove.includes(y))).map((r) => r.auth_identity_id))
    for (const aid of new Set(x.holderMethods.map((r) => r.auth_identity_id))) {
      if (removedAi.has(aid)) continue
      const row = x.holderMethods.find((r) => r.auth_identity_id === aid)
      await auth.updateAuthIdentities({ id: aid, app_metadata: { ...(row?.app_metadata ?? {}), [TOKENS_VALID_AFTER]: after } })
    }
  } catch (e: any) {
    await auditRow(c, admin, "admin.customers.email_recovery", "failed", { proof_method: p.method }, { ...summary, error: String(e?.message ?? e).slice(0, 200) })
    throw e
  }
  c.resolve(C.LOGGER)?.info?.(`[sedra] customer email recovery: ${JSON.stringify({ ...summary, at })}`)
  // Notifications: the claimant by email (the proven address); the holder by an in-account notice (its only contact
  // was the recovered address). Email may be unavailable (production email is off): recorded, not fatal.
  let claimant_notified: string
  try {
    claimant_notified = await sendEmail(c, { to: p.email, subject: "Your Sedra account email was restored", text: "Sedra support has restored this email address to your account after you proved it. If you did not ask for this, contact Sedra support." })
  } catch { claimant_notified = "not_sent" }
  return { ...summary, methods_removed: x.remove.length, sessions_revoked: x.holderMethods.length > 0, at, claimant_notified, holder_notified: "in_account_notice" }
}

/** Writes an audit row. With `required`, returns false instead of swallowing a failure (the caller aborts). */
async function auditRow(c: any, actor: { type: string; id: string }, capability: string, status: "success" | "failed", input: unknown, result: unknown, required = false) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: actor.type, actor_id: actor.id, tenant_id: null, capability, action_class: "sensitive", status, channel: actor.type === "customer" ? "customer" : "app", input_redacted: input as any, result_summary: result as any, duration_ms: 0 })
    return true
  } catch (e: any) {
    c.resolve(C.LOGGER)?.error?.(`[sedra] recovery audit write failed: ${e?.message ?? e}`)
    if (required) return false
    return true
  }
}
