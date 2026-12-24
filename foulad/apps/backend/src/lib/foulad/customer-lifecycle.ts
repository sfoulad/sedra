import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { customerAuthV2 } from "./customer-auth-v2"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { eraseCustomer } from "./customers"
import { identitiesOf, methodEmailProven } from "./customer-auth"
import { isQaOAuthProvider } from "./qa-auth"
import { sendEmail } from "./email"

/**
 * Customer data lifecycle (D15, owner decisions 2026-12-02; behind SEDRA_CUSTOMER_AUTH_V2, inert when off).
 * - Inactive accounts are CLOSED after INACTIVE_CLOSE_MONTHS (24) without a sign-in, after an advance notice
 *   INACTIVE_NOTICE_DAYS (30) before closure. Closing is the account erasure the customer can request themselves
 *   (customers.eraseCustomer: name, email, phone, addresses and sign-in methods go; order and reservation records stay,
 *   as the law and the merchants' books require). No order is deleted. A customer who signs in after the notice
 *   cancels it (the activity marker moves and the notice is cleared).
 * - Sign-in security records (the customer sign-in audit entries, which carry masked numbers only, and the SMS
 *   counters) are kept SIGN_IN_RECORD_RETENTION_MONTHS (12) and then purged.
 * - Holds: `SEDRA_RETENTION_HOLD=1` pauses the closures and the purge for the whole platform (a legal or security hold,
 *   documented in docs/privacy-retention.md); a customer with `metadata.sedra_retention_hold = true` is neither closed
 *   nor purged. Holds are set by a platform administrator only (customer metadata is not writable by shoppers).
 * Owner decision: phone-only accounts (no verified email) are never auto-closed; they can still ask for deletion (strong sign-in).
 * Idempotent: a closed account carries `sedra_erased_at` and is skipped; a notice is sent once (`sedra_closure_notice_at`).
 * Accounts are global (one customer, many businesses), so nothing here is tenant data; no tenant id is read or written.
 */
export const INACTIVE_CLOSE_MONTHS = 24
export const INACTIVE_NOTICE_DAYS = 30
export const SIGN_IN_RECORD_RETENTION_MONTHS = 12
export const LAST_SIGN_IN_KEY = "sedra_last_sign_in_at"
export const CLOSURE_NOTICE_KEY = "sedra_closure_notice_at"
export const HOLD_KEY = "sedra_retention_hold"
/** The activity marker is written at most once a day per customer. */
const TOUCH_EVERY_MS = 86_400_000
const BATCH = 200
/** Audit capabilities that record customer sign-in and linking events (masked numbers, reason codes; no secrets). */
export const SIGN_IN_AUDIT_PREFIXES = ["customer.phone.", "customer.sign_in_methods.", "customer.account.email_conflict", "customer.account.claim", "customer.auth."]

/**
 * Legally required transaction records are NEVER deleted or anonymised by these jobs (owner 2026-12-02): orders, order
 * lines and addresses, payments, captures, refunds, payment records, invoices and receipts, reservations, and the audit
 * entries tied to them. Closing an account pseudonymises the customer's own personal fields only (customers.eraseCustomer);
 * the orders keep their own contact and delivery data as the law and the merchants' books require.
 * Every SQL statement the lifecycle runs is one of the fixed, named LIFECYCLE_STATEMENTS below (no query is built from input or by pattern); a statement writing a table outside this allowlist is refused.
 */
export const LIFECYCLE_WRITE_ALLOWLIST = [
  "customer", // metadata markers (activity, notice, closure); personal fields via the module's erasure
  "foulad_audit_log", // only the customer sign-in entries older than 12 months (SIGN_IN_AUDIT_PREFIXES), never entries tied to orders or payments
  "foulad_sms_counter", // expired SMS abuse and usage counters
] as const
/** Tables (and prefixes) that hold transaction records. Listed for the guard's refusal message and for the tests. */
export const PROTECTED_TRANSACTION_TABLES = ["order", "order_address", "order_line_item", "order_item", "order_transaction", "order_change", "payment", "payment_collection", "payment_session", "capture", "refund", "foulad_payment_record", "foulad_booking", "invoice", "receipt", "cart", "fulfillment"] as const

/**
 * The ONLY SQL the lifecycle runs: named statements, each a fixed text with `?` parameters (nothing is concatenated from input). Reads
 * select customers; the two writes delete from the allowlisted tables. `run` refuses any name outside this table.
 */
export const LIFECYCLE_STATEMENTS = {
  noticeCandidates: { writes: null, sql: `select id, email, metadata from customer where has_account = true and deleted_at is null and (metadata->>'sedra_erased_at') is null
        and (metadata->>'sedra_erase_claimed_at') is null
        and coalesce(metadata->>'${HOLD_KEY}', 'false') <> 'true' and (metadata->>'${CLOSURE_NOTICE_KEY}') is null
        and coalesce((metadata->>'${LAST_SIGN_IN_KEY}')::timestamptz, created_at) < ? order by created_at limit ${BATCH}` },
  closureDue: { writes: null, sql: `select id from customer where has_account = true and deleted_at is null and (metadata->>'sedra_erased_at') is null
        and coalesce(metadata->>'${HOLD_KEY}', 'false') <> 'true' and (metadata->>'${CLOSURE_NOTICE_KEY}')::timestamptz <= ?
        and coalesce((metadata->>'${LAST_SIGN_IN_KEY}')::timestamptz, created_at) < ? order by created_at limit ${BATCH}` },
  erasureStarted: { writes: null, sql: `select id from customer where deleted_at is null and (metadata->>'sedra_erase_claimed_at') is not null and (metadata->>'sedra_erase_claimed_by') = 'self' and (metadata->>'sedra_erased_at') is null
        and coalesce(metadata->>'${HOLD_KEY}', 'false') <> 'true' order by metadata->>'sedra_erase_claimed_at' limit ${BATCH}` },
  signInAuditPurge: { writes: "foulad_audit_log", sql: `delete from foulad_audit_log where id in (select id from foulad_audit_log a where a.created_at < ? and a.actor_type = 'customer' and (${SIGN_IN_AUDIT_PREFIXES.map(() => "capability like ?").join(" or ")})
        and not exists (select 1 from customer cu where cu.id = a.actor_id and cu.metadata->>'${HOLD_KEY}' = 'true') limit 5000) returning id` },
  smsCounterPurge: { writes: "foulad_sms_counter", sql: `delete from foulad_sms_counter where window_end < ? returning id` },
} as const
export type LifecycleStatement = keyof typeof LIFECYCLE_STATEMENTS
const runner = (db: any) => ({ run: (name: LifecycleStatement, params: any[]) => {
  const st = (LIFECYCLE_STATEMENTS as Record<string, { writes: string | null; sql: string }>)[name]
  if (!st) throw new Error(`customer lifecycle: unknown statement ${String(name)}`)
  if (st.writes && !(LIFECYCLE_WRITE_ALLOWLIST as readonly string[]).includes(st.writes)) throw new Error(`customer lifecycle may not write ${st.writes}`)
  return db.raw(st.sql, params)
} })

type C = any
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const monthsAgo = (m: number, now: Date) => { const d = new Date(now); d.setUTCMonth(d.getUTCMonth() - m); return d }
const daysAgo = (n: number, now: Date) => new Date(now.getTime() - n * 86_400_000)
export const holdActive = (env: Record<string, string | undefined> = process.env) => env.SEDRA_RETENTION_HOLD === "1"

/** Records that the customer is active (a sign-in or a session refresh) and cancels a pending closure notice. Best effort. */
export async function touchLastSignIn(c: C, customerId: string, now = new Date()): Promise<void> {
  if (!customerAuthV2()) return
  const customers = c.resolve(Modules.CUSTOMER)
  const [cu] = await customers.listCustomers({ id: customerId }, { take: 1 })
  if (!cu || cu.metadata?.sedra_erased_at) return
  const last = Date.parse(cu.metadata?.[LAST_SIGN_IN_KEY] ?? "") || 0
  if (now.getTime() - last < TOUCH_EVERY_MS && !cu.metadata?.[CLOSURE_NOTICE_KEY]) return
  // The claim keys are left out (writing back the stale read would restore a cancelled claim).
  const { [CLOSURE_NOTICE_KEY]: notice, sedra_erase_claimed_at: _at, sedra_erase_claimed_by: by, ...rest } = cu.metadata ?? {}
  await customers.updateCustomers(customerId, { metadata: { ...rest, [LAST_SIGN_IN_KEY]: now.toISOString() } })
  // Active again. Medusa MERGES metadata, so keys are removed in SQL: the pending notice, and an inactivity closure that started and failed.
  // A request the person made themselves is not cancelled.
  if (notice || by === "inactivity") await pg(c).raw(
    `update customer set metadata = case when metadata->>'sedra_erase_claimed_by' = 'inactivity' then metadata - '${CLOSURE_NOTICE_KEY}' - 'sedra_erase_claimed_at' - 'sedra_erase_claimed_by' else metadata - '${CLOSURE_NOTICE_KEY}' end, updated_at = now() where id = ?`, [customerId])
}

const noticeText = (ar: boolean, days: number) => ar
  ? { subject: "سيتم إغلاق حسابك في سيدرا لعدم النشاط", text: `لم تسجّل الدخول إلى حسابك في سيدرا منذ مدة طويلة. سيُغلق حسابك بعد ${days} يومًا ما لم تسجّل الدخول قبل ذلك. تبقى سجلات طلباتك كما يقتضي القانون.` }
  : { subject: "Your Sedra account will be closed for inactivity", text: `You have not signed in to your Sedra account for a long time. It will be closed in ${days} days unless you sign in before then. Your order records are kept as the law requires.` }

export type LifecycleResult = { held: boolean; noticed: number; notice_failed: number; no_channel: number; exempt_no_verified_email: number; skipped_active: number; closed: number; erasures_finished: number; erasures_failed: number; audit_purged: number; counters_purged: number; skipped?: string }

/** One daily run: notice, closure, purge. */
export async function runCustomerLifecycle(c: C, opts: { now?: Date; env?: Record<string, string | undefined>; notify?: (to: string, m: { subject: string; text: string }) => Promise<void> } = {}): Promise<LifecycleResult> {
  const now = opts.now ?? new Date()
  const env = opts.env ?? process.env
  const out: LifecycleResult = { held: false, noticed: 0, notice_failed: 0, no_channel: 0, exempt_no_verified_email: 0, skipped_active: 0, closed: 0, erasures_finished: 0, erasures_failed: 0, audit_purged: 0, counters_purged: 0 }
  if (!customerAuthV2(env)) return { ...out, skipped: "flag_off" }
  if (holdActive(env)) return { ...out, held: true, skipped: "retention_hold" }
  const notify = opts.notify ?? (async (to, m) => { await sendEmail(c, { to, subject: m.subject, text: m.text }) })
  const db = runner(pg(c))
  const customers = c.resolve(Modules.CUSTOMER)

  // 1) Notice: inactive for (24 months - 30 days), no notice yet. A customer with no address to write to is NOT noticed
  //    and therefore never closed (closure needs a delivered notice).
  const noticeCutoff = daysAgo(INACTIVE_NOTICE_DAYS, monthsAgo(INACTIVE_CLOSE_MONTHS, now))
  const toNotice = await db.run("noticeCandidates", [noticeCutoff])
  for (const cu of toNotice.rows as any[]) {
    // Only a VERIFIED channel: an email a sign-in method proved, or the account's own email when that is proven. No SMS
    // (no paid channel; production SMS is off), so an account with no verified email is never noticed and never closed.
    const to = await verifiedEmailOf(c, cu)
    if (!to) { out.no_channel++; out.exempt_no_verified_email++; continue }
    try {
      await notify(to, noticeText(cu.metadata?.preferred_language === "ar", INACTIVE_NOTICE_DAYS))
      await customers.updateCustomers(cu.id, { metadata: { ...(cu.metadata ?? {}), [CLOSURE_NOTICE_KEY]: now.toISOString(), sedra_closure_notice_channel: "email" } })
      await recordNotice(c, cu.id, now)
      out.noticed++
    } catch { out.notice_failed++ }
  }

  // 2) Closure: noticed at least 30 days ago and still inactive for 24 months.
  const closeCutoff = monthsAgo(INACTIVE_CLOSE_MONTHS, now)
  const due = await db.run("closureDue", [daysAgo(INACTIVE_NOTICE_DAYS, now), closeCutoff])
  for (const r of due.rows as any[]) {
    // Owner decision (option a): an account with NO verified email (phone only) is NEVER closed by this job, whatever else the markers say.
    // It keeps the right to ask for deletion itself (the existing deletion path, which needs a strong sign-in). The 12 month purge of its
    // sign-in security records and the keeping of transaction records still apply to it (step 3 below, and the allowlist).
    // An erasure that was already started (the pseudonym is written, a step failed) is finished whatever is left of the sign-in methods: only a closure
    // that has not started can be exempt.
    const started = !!(await customers.listCustomers({ id: r.id }, { take: 1 }))[0]?.metadata?.sedra_erase_claimed_at
    if (!started && !(await verifiedEmailOf(c, { id: r.id }))) { out.exempt_no_verified_email++; continue }
    // Re-read at closure time: a sign-in since the query (activity markers are written best effort) cancels the closure.
    const [now_] = await customers.listCustomers({ id: r.id }, { take: 1 })
    const last = Date.parse(now_?.metadata?.[LAST_SIGN_IN_KEY] ?? "") || (now_?.created_at ? Date.parse(now_.created_at) : 0)
    if (!now_ || now_.metadata?.sedra_erased_at || now_.metadata?.[HOLD_KEY] === true || !now_.metadata?.[CLOSURE_NOTICE_KEY] || last >= closeCutoff.getTime()) { out.skipped_active++; continue }
    // One account that cannot be erased never blocks the others (or the step below, which tries it again).
    try {
      await eraseCustomer(c, r.id, "DELETE")
      await customers.updateCustomers(r.id, { metadata: { sedra_erased_at: now.toISOString(), sedra_closed_reason: "inactive_24_months" } })
      out.closed++
    } catch (e: any) { c.resolve("logger")?.error?.(`[sedra] inactivity closure failed for ${r.id}: ${e?.name ?? "Error"}`) }
  }

  // 2b) An erasure a customer (or a merchant deletion) STARTED, never a closure (step 2 retries those while still due), and that failed midway is finished here, with or without a closure notice:
  //     the sign-in methods may already be gone, so the person cannot retry it. This is their own request, not an inactivity closure.
  const started = await db.run("erasureStarted", [])
  for (const r of started.rows as any[]) {
    try { await eraseCustomer(c, r.id, "DELETE"); out.erasures_finished++ } catch (e: any) {
      out.erasures_failed++
      c.resolve("logger")?.error?.(`[sedra] unfinished customer erasure failed again for ${r.id}: ${e?.name ?? "Error"}`)
    }
  }

  // 3) Purge of sign-in security records older than 12 months, except those of customers on hold.
  const purgeCutoff = monthsAgo(SIGN_IN_RECORD_RETENTION_MONTHS, now)
  const del = await db.run("signInAuditPurge", [purgeCutoff, ...SIGN_IN_AUDIT_PREFIXES.map((p) => `${p}%`)])
  out.audit_purged = del.rows?.length ?? 0
  const cnt = await db.run("smsCounterPurge", [purgeCutoff])
  out.counters_purged = cnt.rows?.length ?? 0
  return out
}

/** The customer's verified email (existing notification path: transactional email), or null. */
async function verifiedEmailOf(c: C, cu: { id: string; email?: string | null }): Promise<string | null> {
  const rows = await identitiesOf(c, cu.id)
  for (const r of rows) {
    if (isQaOAuthProvider(r.provider) || !methodEmailProven(r)) continue
    const e = String(r.user_metadata?.email ?? (String(r.entity_id).includes("@") ? r.entity_id : "")).trim()
    if (e && !/\.invalid$/i.test(e)) return e
  }
  return null
}

/** The notice is recorded (audit entry, no address): proof that it was sent before the closure. */
async function recordNotice(c: C, customerId: string, now: Date) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "system", actor_id: customerId, tenant_id: null, capability: "customer.lifecycle.closure_notice", action_class: "sensitive", status: "success", channel: "job", input_redacted: { channel: "email", notice_days: INACTIVE_NOTICE_DAYS }, result_summary: { sent_at: now.toISOString() }, duration_ms: 0 })
  } catch { /* the marker on the customer is the authority */ }
}

export async function recordLifecycleRun(c: C, result: LifecycleResult) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "system", actor_id: "customer-lifecycle", tenant_id: null, capability: "customer.lifecycle.run", action_class: "sensitive", status: "success", channel: "job", input_redacted: null, result_summary: result as any, duration_ms: 0 })
  } catch { /* the job heartbeat already records the run */ }
}
