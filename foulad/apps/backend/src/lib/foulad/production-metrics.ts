import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { QA_CUSTOMER_FLAG } from "./qa-auth"

/**
 * Production versus QA in the platform's business metrics (super-admin overview, waiting list, badges).
 *
 * Classification uses AUTHORITATIVE FLAGS ONLY, never handles, emails or names:
 * - test business:  foulad_tenant.settings.test_business = true (set by a platform admin, by the QA fixtures, or at
 *                   self-service provisioning for a test identity);
 * - test identity (person): "user".metadata.sedra_qa_identity = true, set whenever a QA (or local developer)
 *                   session is issued (app-auth.ts issueSession) — the same flag customers already carry;
 * - test identity (API credential): foulad_api_client.test_identity = true (set at issue time only when the issuer
 *                   is a test identity), or, at read time, a credential whose every seat is on a test business (the
 *                   credential's business flag; follows the businesses' current flags, so unflagging a business
 *                   brings its credentials back into production);
 * - QA session rows: audit channel suffix ".qa" (pipeline.ts, admin-audit.ts) and approval requests made by QA or
 *                   confined developer sessions (requested_by_type user.qa / user.test).
 * An audit row is QA when its channel is ".qa", its business is a test business, or its ACTOR is a test identity —
 * the actor decides when tenant_id is null (e.g. a denial before a business was resolved). On a REAL business the
 * actor's flag never hides a genuine fault: server errors and application failures there always count as production.
 *
 * Everything is computed at read time. No audit row, approval or application is changed or deleted.
 */
type C = any
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

/** Person-level test identity flag (users and customers share the key). */
export const TEST_IDENTITY_FLAG = QA_CUSTOMER_FLAG

/** True when a query asked to include QA/test data (`include_test=1|true`). */
export const includeTestParam = (v: unknown) => v === "1" || v === "true" || v === true

/* ---------------- SQL building blocks (trusted aliases only, never user input) ---------------- */

/** Test business by its authoritative flag only (no handle rule). */
export function isFlaggedTestBusiness(t: { settings?: unknown } | null | undefined) {
  let s: any = t?.settings
  if (typeof s === "string") {
    try { s = JSON.parse(s) } catch { s = null }
  }
  return s?.test_business === true
}

/** SQL: test business by its authoritative flag only. */
export const testTenantFlagSql = (alias: string) => `coalesce(${alias}.settings->>'test_business', 'false') = 'true'`

/**
 * CTEs every classified query starts with. `qa_tenant`: flagged test businesses. `qa_user`: flagged people.
 * `qa_client`: flagged API credentials, or credentials whose every seat is on a flagged test business.
 */
export const QA_CTES = `
  qa_tenant as (select t.id from foulad_tenant t where ${testTenantFlagSql("t")}),
  qa_user as (select u.id from "user" u where coalesce(u.metadata->>'${TEST_IDENTITY_FLAG}', 'false') = 'true'),
  qa_client as (
    select c.id from foulad_api_client c where c.test_identity = true
    union
    select m.actor_id from foulad_tenant_member m left join qa_tenant q on q.id = m.tenant_id
     where m.actor_type = 'api_client' and m.deleted_at is null
     group by m.actor_id
    having bool_and(q.id is not null)
  )`

/** An actor (type/id columns) that is a flagged test identity. */
export const qaActorSql = (typeCol: string, idCol: string) =>
  `((${typeCol} in ('user', 'user.qa', 'user.test') and ${idCol} in (select id from qa_user)) or (${typeCol} = 'api_client' and ${idCol} in (select id from qa_client)))`

/** SQL: the stable error code of an audit row (alias). */
const codeSql = (a: string) => `split_part(coalesce(${a}.error, ''), ':', 1)`

/** SQL twin of problemBucket(): the row is a server error or an application failure (a genuine fault). */
export const faultSql = (a: string) => {
  const known = [...SECURITY, ...VALIDATION, ...APPLICATION, ...SERVER].map((c) => `'${c}'`).join(", ")
  const code = codeSql(a)
  return `(${a}.status in ('failed', 'denied') and (${code} in ('internal', 'unavailable', 'conflict', 'idempotency_conflict')
    or (${code} = 'not_found' and ${a}.status = 'failed') or (${a}.status = 'failed' and ${code} not in (${known}))))`
}

/**
 * An audit row (alias) attributed to QA: ".qa" channel, a test business, or a flagged actor — but a flagged actor
 * never moves a genuine fault (server error / application failure) on a real business out of production.
 */
export const qaAuditSql = (a: string) =>
  `(${a}.channel like '%.qa' or ${a}.tenant_id in (select id from qa_tenant) or (${qaActorSql(`${a}.actor_type`, `${a}.actor_id`)} and (${a}.tenant_id is null or not ${faultSql(a)})))`

/** An approval request (alias) attributed to QA. */
export const qaApprovalSql = (r: string) =>
  `(${r}.tenant_id in (select id from qa_tenant) or ${r}.requested_by_type in ('user.qa', 'user.test') or ${qaActorSql(`${r}.requested_by_type`, `${r}.requested_by_id`)})`

/** A seller application (alias) attributed to QA: a flagged applicant, or a flagged test marketplace as the target. */
export const qaApplicationSql = (v: string) =>
  `(${v}.applicant_user_id in (select id from qa_user) or ${v}.target_tenant_id in (select id from qa_tenant))`

/* ---------------- Problem buckets ---------------- */

export const PROBLEM_BUCKETS = ["server_errors", "application_failures", "client_validation", "security_refusals", "approval_rejections"] as const
export type ProblemBucket = (typeof PROBLEM_BUCKETS)[number]

const SECURITY = new Set(["unauthenticated", "forbidden", "tenant_forbidden", "not_a_member", "rate_limited"])
// report_window_too_large (422): the caller asked for a period too large to report; a request to narrow, not a fault.
const VALIDATION = new Set(["invalid_input", "tenant_required", "idempotency_key_required", "report_window_too_large", "unprocessable"])
const APPLICATION = new Set(["not_found", "conflict", "idempotency_conflict"])
const SERVER = new Set(["internal", "unavailable"])

/** Stable error code of an audit row (`"<code>: <message>"`), or "" when there is none. */
export const errorCode = (error: string | null | undefined) => String(error ?? "").split(":")[0].trim()

/**
 * Bucket of a failed/denied audit row, from its status and stable error code only:
 * - server_errors: internal/unavailable (5xx) and any failure without a known code (an unexpected exception);
 * - application_failures: business-rule outcomes of a valid call (404 not_found, 409 conflict/idempotency_conflict);
 * - client_validation: the caller sent something invalid (400 invalid_input, tenant_required, idempotency_key_required,
 *   422 report_window_too_large, and an unknown capability name);
 * - security_refusals: 401/403 (unauthenticated, forbidden, tenant_forbidden, not_a_member) and 429 rate_limited;
 * - approval_rejections: a person rejected an approval request (status denied, no error) — a decision, not a fault.
 */
export function problemBucket(status: string, error: string | null | undefined): ProblemBucket {
  const code = errorCode(error)
  if (SECURITY.has(code)) return "security_refusals"
  if (VALIDATION.has(code)) return "client_validation"
  if (code === "not_found" && status === "denied") return "client_validation" // unknown capability (pre-check)
  if (APPLICATION.has(code)) return "application_failures"
  if (SERVER.has(code)) return "server_errors"
  if (!code && status === "denied") return "approval_rejections"
  return "server_errors"
}

const emptyBuckets = () => Object.fromEntries(PROBLEM_BUCKETS.map((b) => [b, 0])) as Record<ProblemBucket, number>
const total = (b: Record<ProblemBucket, number>) => PROBLEM_BUCKETS.reduce((n, k) => n + b[k], 0)

/**
 * One scan of the audit log since `since`: operations by channel and status, and failed/denied rows bucketed, each
 * split into production and QA. (Uses the created_at index.)
 */
export async function auditSummary(c: C, since: Date) {
  const { rows } = await pg(c).raw(
    `with ${QA_CTES}
     select a.channel, a.status, ${codeSql("a")} as code, ${qaAuditSql("a")} as qa, count(*)::int as n
       from foulad_audit_log a
      where a.deleted_at is null and a.created_at >= ?
      group by 1, 2, 3, 4`,
    [since.toISOString()]
  )
  const ops = { production: new Map<string, any>(), qa: new Map<string, any>() }
  const production = emptyBuckets(), qa = emptyBuckets()
  for (const r of rows) {
    const side = r.qa ? "qa" : "production"
    const k = `${r.channel}|${r.status}`
    const m = ops[side]
    m.set(k, { channel: r.channel, status: r.status, calls: (m.get(k)?.calls ?? 0) + r.n })
    if (r.status === "failed" || r.status === "denied") (r.qa ? qa : production)[problemBucket(r.status, r.code)] += r.n
  }
  const sorted = (m: Map<string, any>) => [...m.values()].sort((x, y) => `${x.channel}|${x.status}`.localeCompare(`${y.channel}|${y.status}`))
  return {
    operations: { production: sorted(ops.production), qa: sorted(ops.qa) },
    problems: { production: { ...production, total: total(production) }, qa: { ...qa, total: total(qa) } },
  }
}

/** Failed/denied audit rows since `since`, bucketed, production and QA apart. */
export async function problemBreakdown(c: C, since: Date) {
  return (await auditSummary(c, since)).problems
}

/** All audit rows since `since` by channel and status, production and QA apart. */
export async function operationsSplit(c: C, since: Date) {
  return (await auditSummary(c, since)).operations
}

/** Pending approval requests, production and QA apart; `actionable` excludes those already past expiry. */
export async function pendingApprovalsSplit(c: C) {
  const { rows } = await pg(c).raw(
    `with ${QA_CTES}
     select ${qaApprovalSql("r")} as qa, (r.expires_at < now()) as past_expiry, count(*)::int as n
       from foulad_approval_request r
      where r.deleted_at is null and r.status = 'pending'
      group by 1, 2`
  )
  return splitCounts(rows)
}

/** Pending seller applications (waiting list), production and QA apart. */
export async function pendingApplicationsSplit(c: C) {
  const { rows } = await pg(c).raw(
    `with ${QA_CTES}
     select ${qaApplicationSql("v")} as qa, false as past_expiry, count(*)::int as n
       from foulad_vendor_application v
      where v.deleted_at is null and v.status = 'pending'
      group by 1, 2`
  )
  return splitCounts(rows)
}

function splitCounts(rows: any[]) {
  const out = { production: { pending: 0, actionable: 0 }, qa: { pending: 0, actionable: 0 } }
  for (const r of rows) {
    const side = r.qa ? out.qa : out.production
    side.pending += r.n
    if (!r.past_expiry) side.actionable += r.n
  }
  return out
}

/**
 * One page of approval requests, newest first, production only unless `includeTest`. Returns ids (in order), the
 * total matching count, how many QA requests were left out, and which returned ids are QA.
 */
export async function approvalPage(c: C, o: { status?: string; tenantId?: string; before?: Date | null; limit: number; includeTest: boolean }) {
  const where: string[] = ["r.deleted_at is null"]
  const b: any[] = []
  if (o.status) (where.push("r.status = ?"), b.push(o.status))
  if (o.tenantId) (where.push("r.tenant_id = ?"), b.push(o.tenantId))
  const base = where.join(" and ")
  const page = o.before ? `${base} and r.created_at < ?` : base
  const pb = o.before ? [...b, o.before.toISOString()] : b
  const keep = o.includeTest ? "" : `and not ${qaApprovalSql("r")}`
  const k = pg(c)
  const { rows } = await k.raw(
    `with ${QA_CTES} select r.id, ${qaApprovalSql("r")} as qa from foulad_approval_request r where ${page} ${keep} order by r.created_at desc limit ?`,
    [...pb, o.limit]
  )
  const { rows: [cnt] } = await k.raw(
    `with ${QA_CTES} select count(*) filter (where not ${qaApprovalSql("r")})::int as production, count(*) filter (where ${qaApprovalSql("r")})::int as qa
       from foulad_approval_request r where ${base}`,
    b
  )
  return {
    ids: rows.map((r: any) => r.id as string),
    qaIds: new Set<string>(rows.filter((r: any) => r.qa).map((r: any) => r.id)),
    count: cnt.production + (o.includeTest ? cnt.qa : 0),
    excluded: o.includeTest ? 0 : cnt.qa,
  }
}

/** Ids of the given seller applications that are QA (for list filtering and labels). */
export async function qaApplicationIds(c: C, ids: string[]) {
  if (!ids.length) return new Set<string>()
  const { rows } = await pg(c).raw(
    `with ${QA_CTES}
     select v.id from foulad_vendor_application v where v.id in (${ids.map(() => "?").join(", ")}) and ${qaApplicationSql("v")}`,
    ids
  )
  return new Set<string>(rows.map((r: any) => r.id))
}

/** Most recent audit rows, production only unless `includeTest`; each labelled `is_test`. */
export async function recentActivity(c: C, o: { includeTest: boolean; limit?: number }) {
  const { rows } = await pg(c).raw(
    `with ${QA_CTES}
     select a.id, a.created_at, a.actor_type, a.tenant_id, a.capability, a.status, a.channel, ${qaAuditSql("a")} as qa
       from foulad_audit_log a
      where a.deleted_at is null ${o.includeTest ? "" : `and not ${qaAuditSql("a")}`}
      order by a.created_at desc limit ?`,
    [o.limit ?? 10]
  )
  return rows.map((a: any) => ({ id: a.id, at: a.created_at, actor_type: a.actor_type, tenant_id: a.tenant_id, capability: a.capability, status: a.status, channel: a.channel, is_test: !!a.qa }))
}

/**
 * Marks a person as a test identity (idempotent). Called when a QA or local developer session is issued, so QA
 * activity is attributed by the actor's flag even when no business is involved. Never clears the flag.
 */
export async function markTestIdentity(c: C, userId: string) {
  const users = c.resolve(Modules.USER)
  const [u] = await users.listUsers({ id: userId }, { take: 1 })
  if (!u || u.metadata?.[TEST_IDENTITY_FLAG] === true) return
  await users.updateUsers({ id: userId, metadata: { ...(u.metadata ?? {}), [TEST_IDENTITY_FLAG]: true } })
}

/** The person carries the authoritative test identity flag. */
export async function hasTestIdentityFlag(c: C, userId: string) {
  const [u] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
  return u?.metadata?.[TEST_IDENTITY_FLAG] === true
}
