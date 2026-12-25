import crypto from "crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { asciiEmail, ilikeExact } from "./identity-policy"
import { consumeEmailCode, customerEmailProven, customerHasVerifiedContact, identitiesOf, mintCustomerToken, normEmail, provenHolderOf, requireRecentCustomerSignIn, startEmailSignIn } from "./customer-auth"
import { customerBeingErased, erasingRefusal } from "./customer-erasing"
import { eraseCustomer } from "./customers"
import { emailCodeVerifyCheck, recordEmailCodeFailure } from "./email-code-limits"
import { kvCount, kvIncrLocked, withLock } from "./onboarding/kv"
import { customerAuthV2 } from "./customer-auth-v2"
import { maskPhone } from "./redact"
import { QA_CUSTOMER_FLAG } from "./qa-auth"

/**
 * Explicit account claim (D15, ADR 0019 slice 4; owner decisions 2026-12-02). Existing customers (email and password,
 * email-code and guest-order customers) keep their account, orders and history by CLAIMING it from a new sign-in
 * method (mobile number, Apple or Google). Rules, all enforced here:
 * - proof of BOTH identities: the signed-in session of the new method (a sign-in within 10 minutes) and a proof of the
 *   old account: its password, or a one-time code mailed to its email (never the email alone, never the name);
 * - no automatic merging: nothing here runs at sign-in; the person asks for it;
 * - no duplicates: the account the new method created at its first sign-in is retired (it must still be empty: no
 *   order, no booking), its sign-in methods, open cart, saved addresses and business links move to the old account,
 *   and the old account keeps all its orders and history. An account with orders of its own is never merged
 *   automatically (409 claim_needs_support);
 * - audited (customer.account.claimed / customer.account.claim_refused: ids and the kind of proof, no secrets).
 * Flag off: unavailable (403 claim_not_available): the pre-v2 behaviour has no claim.
 */
type C = any
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
/** Wrong proofs (password or code) for one earlier account, from any connection, before it is locked for a day. Durable (shared cache, fail closed). */
export const CLAIM_FAILURES_PER_TARGET_PER_DAY = 10
const failKey = (email: string) => `sedra:claim:fail:${sha(email)}`
const locked = () => new FouladError("rate_limited", "Too many attempts to claim this account. Try again tomorrow.", { reason: "claim_locked", retry_after_ms: 86_400_000 }, {
  en: "Too many attempts to claim this account. Try again tomorrow.", ar: "محاولات كثيرة لاسترداد هذا الحساب. حاول مرة أخرى غدًا.",
})

export type ClaimProof = { kind: "password"; email: string; password: string } | { kind: "email_code"; email: string; code: string }

async function audit(c: C, actor: string, capability: string, status: "success" | "denied", detail: Record<string, unknown>) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "customer", actor_id: actor, tenant_id: null, capability, action_class: "sensitive", status, channel: "customer", input_redacted: detail as any, result_summary: null, duration_ms: 0 })
  } catch (e: any) { c.resolve("logger")?.error?.(`[sedra] claim audit write failed: ${e?.message ?? e}`) }
}

const notAvailable = () => new FouladError("forbidden", "Claiming an earlier account is not available", { reason: "claim_not_available" })
const proofFailed = () => new FouladError("unauthenticated", "We could not verify that account. Check the details and try again.", { reason: "claim_proof_failed" }, {
  en: "We could not verify that account. Check the details and try again.", ar: "تعذّر التحقق من ذلك الحساب. تحقق من البيانات وحاول مرة أخرى.",
})

/** Step 1 (code proof): mails a one-time code to the earlier account's address. The answer never says whether an account exists. */
export async function startClaimEmailCode(c: C, emailRaw: string, locale: "en" | "ar" = "en", ip?: string | null) {
  if (!customerAuthV2()) throw notAvailable()
  const email = normEmail(emailRaw)
  const target = asciiEmail(email) ? await accountOfEmail(c, email) : null
  // Same answer (and the same rate limits) whether or not an account exists: a code is only sent when one exists AND its address is
  // proven (see accountOfEmail: an unproven password registration never receives a claim code).
  if (!target?.proven) return { sent: true, expires_in: 600 }
  const out = await startEmailSignIn(c, email, locale, null, "claim", ip)
  return { sent: true, expires_in: out.expires_in }
}

/**
 * The registered account an address belongs to, and whether that address is PROVEN to be its holder's. A proven holder (an email code or an
 * authoritative provider email on one of its methods) always wins over an account that merely registered the address with a password:
 * a stock email-and-password registration is unverified and can be a pre-registration by someone else (account pre-hijacking), so a
 * mailed code alone never moves a new sign-in into it.
 */
async function accountOfEmail(c: C, email: string): Promise<{ id: string; proven: boolean } | null> {
  const holder = await provenHolderOf(c, email, "")
  if (holder) return { id: holder, proven: true }
  const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ email: { $ilike: ilikeExact(email) }, has_account: true }, { take: 1 })
  if (cu && !/\.invalid$/i.test(String(cu.email))) return { id: cu.id as string, proven: await customerEmailProven(c, cu) }
  return null
}

/** Proof of the old account: its customer id, or a refusal. Wrong proofs are counted per target account (durable) and per (address, connection). */
async function proveOldAccount(c: C, proof: ClaimProof, ip?: string | null): Promise<string> {
  const email = normEmail(proof.email)
  if (!asciiEmail(email)) throw proofFailed()
  // Lockout first: any connection, one earlier account. Then the per (address, connection) limit shared with the email-code path.
  if ((await kvCount(c, failKey(email), true)) >= CLAIM_FAILURES_PER_TARGET_PER_DAY) throw locked()
  await emailCodeVerifyCheck(c, "claim", email, ip)
  const fail = async () => { await kvIncrLocked(c, failKey(email), 86_400, true); await recordEmailCodeFailure(c, "claim", email, ip); return proofFailed() }
  if (proof.kind === "password") {
    let out: any
    try {
      out = await c.resolve(Modules.AUTH).authenticate("emailpass", { url: "", headers: {}, query: {}, body: { email, password: proof.password }, protocol: "https" })
    } catch { throw await fail() }
    const id = out?.success ? out.authIdentity?.app_metadata?.customer_id : null
    if (!id) throw await fail()
    return id as string
  }
  // consumeEmailCode counts and limits failed codes per address and IP (email-code-limits.ts).
  let verified: string
  try { verified = (await consumeEmailCode(c, email, proof.code, "claim", ip)).email } catch (e: any) {
    if (e?.code === "rate_limited") throw e
    throw await fail()
  }
  const target = await accountOfEmail(c, verified)
  if (!target) throw await fail()
  // A mailed code proves the MAILBOX, not that the account is its owner's: refused for an account whose address nobody proved.
  if (!target.proven) throw new FouladError("forbidden", "This account's email address was never verified, so a code cannot claim it.", { reason: "claim_email_unproven" }, {
    en: "This account's email address was never verified, so an emailed code cannot connect it. Use its password, or contact support.", ar: "لم يُتحقق من البريد الإلكتروني لهذا الحساب، لذا لا يمكن ربطه برمز بريدي. استخدم كلمة مروره أو تواصل مع الدعم.",
  })
  return target.id
}

/** An account the new method created and nothing happened in: no order, no reservation. */
async function assertRetirable(c: C, accountId: string) {
  const { rows } = await pg(c).raw(
    `select (select count(*) from "order" where customer_id = ? and deleted_at is null)::int as orders,
            (select count(*) from foulad_booking where customer_id = ? and deleted_at is null)::int as bookings`, [accountId, accountId])
  if (Number(rows[0]?.orders ?? 0) > 0 || Number(rows[0]?.bookings ?? 0) > 0) {
    throw new FouladError("conflict", "This account already has orders of its own, so it cannot be joined automatically. Contact Sedra support.", { reason: "claim_needs_support" }, {
      en: "This account already has orders of its own, so it cannot be joined automatically. Contact Sedra support.", ar: "لهذا الحساب طلبات خاصة به، لذلك لا يمكن ربطه تلقائيًا. تواصل مع دعم سيدرا.",
    })
  }
}

/**
 * Step 2: joins the signed-in session's account (A, created by the new method) to the earlier account (B) after both
 * proofs. Returns a session token for B that keeps the new method's sign-in time (`keep`), so the cart, the 10 minute
 * recency and the 90 day limit continue. B's data never moves; A's methods, cart and addresses do.
 */
export async function claimEarlierAccount(c: C, sessionCustomerId: string, authorization: string | undefined, authIdentityId: string | null, proof: ClaimProof, ip?: string | null) {
  if (!customerAuthV2()) throw notAvailable()
  requireRecentCustomerSignIn(authorization)
  const refuse = async (reason: string, e: unknown) => { await audit(c, sessionCustomerId, "customer.account.claim_refused", "denied", { reason, proof: proof.kind }); throw e }
  // Identity containment: an account whose only proof is a test number (QA flag) never reaches a real customer's central account,
  // not even by proving a matching email or phone.
  const [session] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: sessionCustomerId }, { take: 1 })
  if (session?.metadata?.[QA_CUSTOMER_FLAG] === true) return refuse("qa_identity_confined", new FouladError("forbidden", "Test accounts cannot be joined to a real account", { reason: "qa_identity_test_businesses_only" }))
  let target: string
  try { target = await proveOldAccount(c, proof, ip) } catch (e: any) { return refuse(String(e?.details?.reason ?? e?.code ?? "error"), e) }
  if (target === sessionCustomerId) {
    return { claimed: false, already_yours: true, customer_id: target }
  }
  const [oldAccount] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: target }, { take: 1 })
  if (!oldAccount || oldAccount.has_account !== true) return refuse("not_found", proofFailed())
  return withLock(c, `claim:${[sessionCustomerId, target].sort().join(":")}`, async () => {
    try { await assertRetirable(c, sessionCustomerId) } catch (e) { return refuse("claim_needs_support", e) }
    const mine = await identitiesOf(c, sessionCustomerId)
    const theirs = await identitiesOf(c, target)
    // One number per account, and a provider subject belongs to one account: a second method of a kind the old account
    // already has cannot be added silently; the person removes the old one first from the old account's security page.
    const kinds = new Set(theirs.map((r) => r.provider))
    const clash = mine.find((r) => kinds.has(r.provider) && r.provider !== "emailpass")
    if (clash) return refuse("method_conflict", new FouladError("conflict", "The earlier account already has a sign-in method of this kind.", { reason: "claim_method_conflict", method: String(clash.provider).replace(/^sedra_/, "") }))
    const db = pg(c)
    const moved = [...new Set(mine.map((r) => r.auth_identity_id))]
    if (!moved.length) return refuse("no_session_method", new FouladError("unauthenticated", "Please sign in again", { reason: "session_revoked" }))
    const attach = (to: string) => db.raw(`update auth_identity set app_metadata = jsonb_set(coalesce(app_metadata, '{}'::jsonb), '{customer_id}', to_jsonb(?::text)) where id = any(?) and deleted_at is null`, [to, moved])
    // Never join an account that is being erased (as signInIdentity: checked before and again after the write).
    if (await customerBeingErased(c, target)) return refuse("account_deletion_in_progress", erasingRefusal())
    await attach(target)
    if (await customerBeingErased(c, target)) { await attach(sessionCustomerId); return refuse("account_deletion_in_progress", erasingRefusal()) }
    // The open cart follows the person (criterion 4): every unfinished cart of A is attached to B.
    const carts = await db.raw(`update cart set customer_id = ?, updated_at = now() where customer_id = ? and completed_at is null and deleted_at is null returning id`, [target, sessionCustomerId])
    await db.raw(`update customer_address set customer_id = ? where customer_id = ? and deleted_at is null`, [target, sessionCustomerId])
    // Business links and relationships: moved unless B already has them.
    await db.raw(`delete from foulad_tenant_foulad_tenant_customer_customer a where a.customer_id = ? and exists (select 1 from foulad_tenant_foulad_tenant_customer_customer b where b.customer_id = ? and b.foulad_tenant_id = a.foulad_tenant_id and b.deleted_at is null)`, [sessionCustomerId, target])
    await db.raw(`update foulad_tenant_foulad_tenant_customer_customer set customer_id = ? where customer_id = ? and deleted_at is null`, [target, sessionCustomerId])
    // The retired account keeps nothing: its saved-cart pointers go to B, then it is removed (soft delete, auditable).
    const customers = c.resolve(Modules.CUSTOMER)
    const [fresh] = await customers.listCustomers({ id: sessionCustomerId }, { take: 1 })
    const savedFrom = fresh?.metadata?.sedra_carts ?? {}
    if (Object.keys(savedFrom).length) await customers.updateCustomers(target, { metadata: { ...(oldAccount.metadata ?? {}), sedra_carts: { ...(oldAccount.metadata?.sedra_carts ?? {}), ...savedFrom } } })
    await customers.softDeleteCustomers([sessionCustomerId])
    // An erasure that began while the data was moving listed the sign-in methods and addresses before they arrived: run it again over them.
    if (await customerBeingErased(c, target)) {
      await eraseCustomer(c, target, "DELETE")
      return refuse("account_deletion_in_progress", erasingRefusal())
    }
    const claims: any = require("jsonwebtoken").decode(String(authorization ?? "").replace(/^Bearer\s+/i, "")) ?? {}
    const aiId = (authIdentityId && moved.includes(authIdentityId) ? authIdentityId : moved[0]) as string
    const provider = mine.find((r) => r.auth_identity_id === aiId)?.provider ?? ""
    const out = mintCustomerToken(c, target, aiId, provider, { auth_time: typeof claims.auth_time === "number" ? claims.auth_time : undefined, sf_since: typeof claims.sf_since === "number" ? claims.sf_since : null })
    await audit(c, target, "customer.account.claimed", "success", { from_customer_id: sessionCustomerId, proof: proof.kind, methods: mine.map((r) => String(r.provider).replace(/^sedra_/, "")), phone: maskPhone(mine.find((r) => r.provider === "sedra_phone")?.user_metadata?.phone_e164 ?? ""), carts_moved: carts.rows?.length ?? 0, proof_ref: sha(`${target}:${proof.kind}`).slice(0, 12) })
    return { claimed: true, customer_id: target, ...out, cart_ids: (carts.rows ?? []).map((r: any) => r.id), has_verified_contact: await customerHasVerifiedContact(c, target) }
  })
}
