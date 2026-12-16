import { Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { FouladError } from "../errors"
import { isTestBusiness } from "../test-business"
import { isTestEmail } from "../test-accounts"
import { resolveTenant } from "../pipeline"
import type { Actor } from "../authz"
import { getPolicy } from "./policy"
import { revokeInvitations } from "./invitations"
import { QA_SUITE_PREFIX, QA_SUITE_EMAIL, isQaSuiteIdentity } from "./qa-suite-identity"
import { isPermanentQaBusiness, logPermanentQaRefusal, PERMANENT_QA_REASON } from "./qa-permanent"

/**
 * Production QA reviewer: a reserved test identity listed in policy qa_reviewers may review, run expiry for and
 * clean up TEST businesses only. It is not Platform Admin: no real business, policy, plan or merchant is reachable,
 * and every action is audited with actor "qa_reviewer:<user>".
 */
type C = any

export async function qaReviewer(c: C, actor: Actor) {
  if (actor.type !== "user") throw new FouladError("forbidden", "QA reviewers are people", { reason: "qa_reviewer_only" })
  const [u] = await c.resolve(Modules.USER).listUsers({ id: actor.id }, { take: 1 })
  const email = String(u?.email ?? "").toLowerCase()
  const policy = await getPolicy(c)
  if (!isTestEmail(email) || !policy.qa_reviewers.map((x) => x.toLowerCase()).includes(email)) throw new FouladError("forbidden", "Not a QA reviewer", { reason: "qa_reviewer_only" })
  return { ...actor, qaReviewer: true as const, email }
}

/** A test business by id or handle (real businesses look like "not found" to QA reviewers). */
export async function qaTenant(c: C, ref: string) {
  const t = await resolveTenant(c, ref)
  if (!t || !isTestBusiness(t)) throw new FouladError("not_found", "Test business not found")
  return t
}

async function audit(c: C, actorId: string, tenantId: string | null, action: string, detail: unknown) {
  await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "user", actor_id: `qa_reviewer:${actorId}`, tenant_id: tenantId, capability: action, action_class: "write", status: "success", channel: "app.qa", input_redacted: detail as any, result_summary: null, duration_ms: 0 }).catch(() => undefined)
}

export { QA_SUITE_PREFIX, QA_SUITE_EMAIL, isQaSuiteIdentity }

/**
 * Safe cleanup after a QA suite run. Acts ONLY on the exact business ids the run lists (tenant_ids, recorded by the
 * run as it created them), and of those only on self-service QA-plan TEST businesses created by a QA suite identity
 * (QA_SUITE_PREFIX). Each one is suspended (data kept for audit, hidden, cannot transact). Anything else in the list
 * is refused and reported, never touched. There is no "all QA businesses" mode: without tenant_ids nothing is
 * suspended. Unused registration invitations are revoked only for the listed emails, which must be QA suite
 * identities. Real businesses, other testers' businesses and other QA identities' invitations are never touched.
 */
export async function qaCleanup(c: C, actor: { id: string }, opts: { dry_run?: boolean; tenant_ids?: string[]; emails?: string[] } = {}) {
  const ids = [...new Set(opts.tenant_ids ?? [])]
  if (!opts.dry_run && !ids.length && !opts.emails?.length) {
    throw new FouladError("invalid_input", "List the business ids (tenant_ids) or QA suite emails this run created", { reason: "qa_cleanup_scope_required" })
  }
  const tenants = c.resolve(TENANT_MODULE)
  const listed = ids.length ? await tenants.listTenants({ id: ids }, { take: ids.length }) : []
  const creatorIds = [...new Set(listed.map((t: any) => t.settings?.onboarding?.created_by).filter(Boolean))]
  const users = creatorIds.length ? await c.resolve(Modules.USER).listUsers({ id: creatorIds }, { take: creatorIds.length }) : []
  const emailOf = new Map(users.map((u: any) => [u.id, String(u.email ?? "").toLowerCase()]))
  const targets: any[] = []
  const refused: Array<{ tenant_id: string; reason: string }> = []
  for (const id of ids) {
    const t = listed.find((x: any) => x.id === id)
    const o = t?.settings?.onboarding
    // Defence in depth on top of the suite-only rule: a designated permanent QA business is never cleaned up.
    if (isPermanentQaBusiness(t ?? { id })) { refused.push({ tenant_id: id, reason: PERMANENT_QA_REASON }); await logPermanentQaRefusal(c, t ?? { id }, "qa.cleanup", `qa_reviewer:${actor.id}`); continue }
    if (!t || !isTestBusiness(t) || o?.self_service !== true || o?.qa_plan !== true) refused.push({ tenant_id: id, reason: "not_a_qa_business" })
    else if (!isQaSuiteIdentity(emailOf.get(o.created_by))) refused.push({ tenant_id: id, reason: "not_created_by_qa_suite_identity" })
    else targets.push(t)
  }
  const s = c.resolve(ONBOARDING_MODULE)
  const only = (opts.emails ?? []).map((e) => e.toLowerCase()).filter(isQaSuiteIdentity)
  const invites = only.length ? (await s.listRegistrationInvitations({ status: "pending", email: only }, { take: 500 })).filter((i: any) => i.email && isTestEmail(i.email) && isQaSuiteIdentity(i.email)) : []
  let revoked = 0
  if (!opts.dry_run) {
    for (const t of targets) if (t.status !== "suspended" && !isPermanentQaBusiness(t)) await tenants.updateTenants({ id: t.id, status: "suspended", settings: { ...(t.settings ?? {}), qa_cleaned_up_at: new Date().toISOString() } })
    // Conditional (pending only): an invitation used between the listing and this update keeps "used".
    if (invites.length) revoked = (await revokeInvitations(c, `qa_reviewer:${actor.id}`, invites.map((i: any) => i.id))).length
    await audit(c, actor.id, null, "qa.cleanup", { businesses: targets.map((t: any) => t.handle), refused, invitations: revoked })
  }
  return { dry_run: !!opts.dry_run, businesses: targets.map((t: any) => ({ tenant_id: t.id, handle: t.handle, status: opts.dry_run ? t.status : "suspended" })), refused, invitations_revoked: revoked, invitations_pending: invites.length }
}

export { audit as qaAudit }
