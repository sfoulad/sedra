import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { insertMigrationAudit, type AuditInserter } from "../lib/foulad/migration-audit"
import { hashId } from "../lib/foulad/qa-metrics-audit"
import { TEST_IDENTITY_FLAG, testTenantFlagSql } from "../lib/foulad/production-metrics"
import { isTestEmail } from "../lib/foulad/test-accounts"
import { testBusinessSql } from "../lib/foulad/test-business"
import { PERMANENT_QA_HANDLES } from "./qa-business-flags"

/**
 * One-time, owner-approved withdrawal of historical QA seller applications (owner approval 2026-11-30). The #65
 * deploy audit found 38 pending QA applications left behind by production acceptance runs (before the suite withdrew
 * its own application at the end of a run).
 *
 * Scope bound: only applications created before CUTOFF (2026-11-30T15:00:00Z, i.e. the historical ones the audit saw)
 * are considered, and if more than APPROVED_MAX (38, the audited count) qualify, NOTHING is withdrawn and the count is
 * logged for the owner (reason more_than_approved).
 *
 * An application is withdrawn only when ALL of these hold (decideApplication):
 *  - status is pending and it was created before CUTOFF;
 *  - its target is a test business: settings.test_business = true, or a permanent QA handle (qa-shop, qa-market);
 *  - its applicant is provably an automated-test identity: the applicant account's email is a reserved test address
 *    (isTestEmail; production QA and developer sign-ins accept nothing else), AND at least one of: that reserved
 *    email, the sedra_qa_identity flag, a recorded QA session (audit row auth.qa_session.create or an app session
 *    with provider "qa") started no later than the application;
 *  - nothing contradicts it: the applicant account exists, the email copied onto the application (if any) is also
 *    reserved, the applicant has no Apple or Google sign-in, and holds no membership in a business that is not a test
 *    business.
 * A pending application with a test-identity signal or a test target that fails any other condition is NOT withdrawn;
 * its hash is logged under skipped_ambiguous (or skipped_not_test_target) with the reasons.
 *
 * Withdrawal is exactly the product's own transition (POST /sedra/app/applications/:id/withdraw): status pending ->
 * withdrawn (and updated_at), nothing else changed and nothing deleted. That flow sends no event and no notification,
 * so neither does this script. Existing audit rows are never touched; one audit row is added per withdrawal, in the
 * SAME transaction as the status change (if the audit insert fails, the application stays pending). Re-run by hand:
 * `npx medusa exec ./src/scripts/qa-seller-applications-withdraw-rerun.ts`. Idempotent (a withdrawn application is no
 * longer pending). Logs counts and 12-character hashes only. Never fails a deploy.
 */
export const APPROVAL = "owner approval 2026-11-30"
/** Only applications created before this instant are in scope (historical QA applications). */
export const CUTOFF = "2026-11-30T15:00:00Z"
/** The number of historical pending QA applications the #65 audit reported; more than this withdraws nothing. */
export const APPROVED_MAX = 38
const ACTOR_ID = "migration:qa-seller-applications-withdraw"

export type ApplicationFacts = {
  id: string
  status: string
  target_exists: boolean
  target_flagged: boolean
  target_handle: string | null
  applicant_exists: boolean
  applicant_user_email: string | null
  applicant_email: string | null
  applicant_flagged: boolean
  qa_session_audited: boolean
  qa_session_recorded: boolean
  apple_or_google_sign_in: boolean
  member_of_non_test_business: boolean
}
export type Decision = { action: "withdraw" | "skip_ambiguous" | "skip_not_test_target" | "out_of_scope"; reasons: string[]; evidence: string[] }

/** Pure decision (exported for tests). */
export function decideApplication(a: ApplicationFacts): Decision {
  if (a.status !== "pending") return { action: "out_of_scope", reasons: ["not_pending"], evidence: [] }
  const testTarget = a.target_exists && (a.target_flagged || (PERMANENT_QA_HANDLES as readonly string[]).includes(String(a.target_handle)))
  const reserved = isTestEmail(a.applicant_user_email)
  const evidence = [
    ...(reserved ? ["reserved_email"] : []),
    ...(a.applicant_flagged ? ["sedra_qa_identity"] : []),
    ...(a.qa_session_audited ? ["qa_session_audit_row"] : []),
    ...(a.qa_session_recorded ? ["qa_session"] : []),
  ]
  if (!testTarget && !evidence.length) return { action: "out_of_scope", reasons: ["no_test_signal"], evidence }
  const reasons: string[] = []
  if (!a.applicant_exists) reasons.push("applicant_missing")
  if (!evidence.length) reasons.push("applicant_not_proven_test_identity")
  else if (!reserved) reasons.push("applicant_email_not_reserved")
  if (a.applicant_email && !isTestEmail(a.applicant_email)) reasons.push("application_email_not_reserved")
  if (a.apple_or_google_sign_in) reasons.push("applicant_has_apple_or_google_sign_in")
  if (a.member_of_non_test_business) reasons.push("applicant_member_of_non_test_business")
  if (!testTarget) return { action: "skip_not_test_target", reasons: [a.target_exists ? "target_not_test_business" : "no_target_business", ...reasons], evidence }
  return reasons.length ? { action: "skip_ambiguous", reasons, evidence } : { action: "withdraw", reasons: [], evidence }
}

const flagged = (alias: string) => `coalesce(${alias}.metadata->>'${TEST_IDENTITY_FLAG}', 'false') = 'true'`

/** Facts for every pending application created before `cutoff` (read only). */
export async function pendingApplicationFacts(c: any, cutoff: string = CUTOFF): Promise<ApplicationFacts[]> {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select v.id, v.status, v.applicant_email,
            (t.id is not null) as target_exists, coalesce(${testTenantFlagSql("t")}, false) as target_flagged, t.handle as target_handle,
            (u.id is not null) as applicant_exists, u.email as applicant_user_email, coalesce(${flagged("u")}, false) as applicant_flagged,
            exists (select 1 from foulad_audit_log a where a.capability = 'auth.qa_session.create' and a.actor_id = v.applicant_user_id
                     and a.deleted_at is null and a.created_at <= v.created_at) as qa_session_audited,
            exists (select 1 from foulad_app_session s where s.user_id = v.applicant_user_id and s.provider = 'qa'
                     and s.created_at <= v.created_at) as qa_session_recorded,
            exists (select 1 from foulad_app_identity i where i.user_id = v.applicant_user_id and i.provider in ('apple', 'google')
                     and i.deleted_at is null) as apple_or_google_sign_in,
            exists (select 1 from foulad_tenant_member m join foulad_tenant mt on mt.id = m.tenant_id and mt.deleted_at is null
                     where m.actor_type = 'user' and m.actor_id = v.applicant_user_id and m.deleted_at is null
                       and not ${testBusinessSql("mt")}) as member_of_non_test_business
       from foulad_vendor_application v
       left join foulad_tenant t on t.id = v.target_tenant_id and t.deleted_at is null
       left join "user" u on u.id = v.applicant_user_id and u.deleted_at is null
      where v.deleted_at is null and v.status = 'pending' and v.created_at < ?::timestamptz
      order by v.created_at, v.id`,
    [cutoff]
  )
  return rows.map((r: any) => ({ ...r, target_flagged: !!r.target_flagged, applicant_flagged: !!r.applicant_flagged }))
}

export type WithdrawResult = {
  cutoff: string
  approved_max: number
  eligible: number
  refused?: "more_than_approved"
  pending_seen: number
  withdrawn: number
  withdrawn_hashes: string[]
  skipped_ambiguous: { hash: string; reasons: string[] }[]
  skipped_not_test_target: { hash: string; reasons: string[] }[]
  changed_meanwhile: string[]
  evidence: Record<string, number>
}

export async function withdrawQaSellerApplications(container: any, opts: { cutoff?: string; max?: number; insertAudit?: AuditInserter } = {}): Promise<WithdrawResult> {
  const cutoff = opts.cutoff ?? CUTOFF, max = opts.max ?? APPROVED_MAX, insertAudit = opts.insertAudit ?? insertMigrationAudit
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const facts = await pendingApplicationFacts(container, cutoff)
  const out: WithdrawResult = { cutoff, approved_max: max, eligible: 0, pending_seen: facts.length, withdrawn: 0, withdrawn_hashes: [], skipped_ambiguous: [], skipped_not_test_target: [], changed_meanwhile: [], evidence: {} }
  const toWithdraw: { f: ApplicationFacts; d: Decision }[] = []
  for (const f of facts) {
    const d = decideApplication(f)
    const hash = hashId(f.id)
    if (d.action === "skip_ambiguous") out.skipped_ambiguous.push({ hash, reasons: d.reasons })
    else if (d.action === "skip_not_test_target") out.skipped_not_test_target.push({ hash, reasons: d.reasons })
    else if (d.action === "withdraw") toWithdraw.push({ f, d })
  }
  out.eligible = toWithdraw.length
  // Scope bound: more than the owner approved means something unexpected matched. Change nothing; report the count.
  if (toWithdraw.length > max) return { ...out, refused: "more_than_approved" }
  for (const { f, d } of toWithdraw) {
    const hash = hashId(f.id)
    // Same transition as the product's withdraw route (pending -> withdrawn), conditional on the row still being
    // pending, and committed together with its audit row.
    const done = await pg.transaction(async (trx: any) => {
      const r = await trx.raw(
        `update foulad_vendor_application set status = 'withdrawn', updated_at = now() where id = ? and status = 'pending' and deleted_at is null returning target_tenant_id`,
        [f.id]
      )
      if (!r.rowCount) return false
      await insertAudit(trx, {
        actor_id: ACTOR_ID, tenant_id: r.rows[0].target_tenant_id ?? null, capability: "applications.withdraw", action_class: "write", channel: "migration.qa",
        input_redacted: { application_id: f.id, approval: APPROVAL, evidence: d.evidence },
        result_summary: { previous_status: "pending", status: "withdrawn", notifications: "none" },
      })
      return true
    })
    if (!done) { out.changed_meanwhile.push(hash); continue }
    out.withdrawn++
    out.withdrawn_hashes.push(hash)
    for (const e of d.evidence) out.evidence[e] = (out.evidence[e] ?? 0) + 1
  }
  return out
}

export default async function qaSellerApplicationsWithdraw({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    const r = await withdrawQaSellerApplications(container)
    if (r.refused) log.warn(`[sedra] QA seller applications NOT withdrawn: ${r.eligible} qualify, more than the ${r.approved_max} approved; nothing changed (${APPROVAL}): ${JSON.stringify(r)}`)
    else log.info(`[sedra] QA seller applications withdrawn (${APPROVAL}; runs once; no notifications): ${JSON.stringify(r)}`)
  } catch (e: any) {
    log.warn(`[sedra] QA seller applications withdrawal stopped: ${String(e?.code ?? e?.name ?? "Error").slice(0, 40)}`)
  }
}
