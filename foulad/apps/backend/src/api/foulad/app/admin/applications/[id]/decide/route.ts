import { isAccountDeleted } from "../../../../../../../lib/foulad/account-deleted"
import { activateOwnedTenant, createUserSeat, PENDING_OWNER, provisionCompleting, claimApplication, commitDecision, ownerlessAlert, finishNotices, releaseApplicationClaim, takeNotices, rollBackVendorApproval, suspendIfOwnerless, vendorOfApproval } from "../../../../../../../lib/foulad/tenant-owner-lock"
import { z } from "zod"
import { Modules } from "@medusajs/framework/utils"
import { appRoute } from "../../../../_route"
import { APP_ACCESS_MODULE } from "../../../../../../../modules/app-access"
import { TENANT_MODULE } from "../../../../../../../modules/tenant"
import { MARKETPLACE_MODULE } from "../../../../../../../modules/marketplace"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { provisionTenant } from "../../../../../../../lib/foulad/provision"
import { assertQaActorMayAct, credentialUseRefused, isTestIdentityUser } from "../../../../../../../lib/foulad/qa-scope"
import { resolveNotificationActions } from "../../../../../../../lib/foulad/notification-meta"
import { errorClass, stableError } from "../../../../../../../lib/foulad/safe-error"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../../../../../modules/agent-governance"

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "seller"

/**
 * POST /foulad/app/admin/applications/:id/decide (super admin)
 * approve own_store → provisions a new business (sales channel, stock location, shipping, storefront key) owned by the applicant.
 * approve marketplace_vendor → creates a vendor seat in the chosen marketplace owned by the applicant.
 */
export const POST = appRoute(
  {
    superAdmin: true,
    body: z.object({
      decision: z.enum(["approve", "reject"]),
      note: z.string().max(500).optional(),
      handle: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(40).optional(),
      commission_rate: z.number().min(0).max(50).optional(),
      test_business: z.boolean().optional().describe("own_store only: mark the new business as an internal test business"),
    }),
  },
  async (req, b, ctx) => {
    // The WHOLE body, including the steps after the business or vendor exists (application update, audit, notifications): an unexpected error
    // leaves as a stable retryable 409 approval_failed with the error class only (sendError would log the raw message).
    try { return await decideApplication(req, b, ctx) } catch (e: any) { throw stableError(e, "approval_failed", "Approving the application failed. Try again.") }
  }
)

async function decideApplication(req: any, b: any, ctx: any) {
  const c: any = req.scope
  const access = c.resolve(APP_ACCESS_MODULE)
  const [a] = await access.listVendorApplications({ id: req.params.id }, { take: 1 })
  if (!a) throw new FouladError("not_found", "Application not found")
  // An approved application whose audit row or notices could not be written after the decision: a repeated approve completes them (once).
  if (a.status === (b.decision === "approve" ? "approved" : "rejected") && Array.isArray(a.result?.notices_pending) && a.result.notices_pending.length) return completeNotices(c, a, b.decision, ctx)
  if (a.status !== "pending") throw new FouladError("conflict", `Application is ${a.status}`)
  // One decision at a time per application WITHOUT holding a database connection: a conditional one-row update claims it (expires after
  // 5 minutes, so a crashed caller never blocks it for good); a second caller gets a retryable 409 at once.
  const claim = await claimApplication(c, a.id)
  if (!claim) throw new FouladError("conflict", "This application is being decided. Try again in a moment", { reason: "approval_in_progress", retryable: true })
  try { return await decideLocked(c, req, b, ctx, claim) } finally { await releaseApplicationClaim(c, a.id, claim) }
}

/** The follow-up steps of a committed decision; returns the names of the steps that failed (class only is logged). */
async function followUps(c: any, a: any, status: string, result: any, decision: string, actorId: string, steps: string[]) {
  const failed: string[] = []
  const log = (step: string, e: any) => { try { c.resolve("logger")?.error?.(`[sedra] application ${a.id} decided but step ${step} failed: ${String(e?.name ?? "Error")}`) } catch { /* no logger */ } }
  if (steps.includes("audit")) {
    try { await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "user", actor_id: actorId, tenant_id: result?.tenant_id ?? null, capability: "platform.applications.decide", action_class: "write", status: "success", channel: "app", input_redacted: { application_id: a.id, decision }, result_summary: result, duration_ms: 0 }) } catch (e: any) { failed.push("audit"); log("audit", e) }
  }
  if (steps.includes("notify")) {
    try {
      // The application is decided: the admins' "new application" notifications no longer require action (CORE-105).
      await resolveNotificationActions(c, [`application:${a.id}`])
      await c.resolve(Modules.EVENT_BUS).emit({ name: "foulad.application.decided", data: { id: a.id, status, applicant_user_id: a.applicant_user_id, business_name: a.business_name } }).catch(() => undefined)
    } catch (e: any) { failed.push("notify"); log("notify", e) }
  }
  return failed
}

const withoutMarkers = (r: any) => { if (!r || typeof r !== "object") return r; const { notices_pending, notices_taken_at, approval_claim, ...rest } = r; return rest }
const publicApplication = (a: any) => a && { ...a, result: withoutMarkers(a.result) }

async function completeNotices(c: any, a: any, decision: string, ctx: any) {
  // The steps are TAKEN (one caller at a time; a taken marker expires after 5 minutes) and the marker is removed only AFTER they succeeded.
  const steps = await takeNotices(c, a.id)
  const access = c.resolve(APP_ACCESS_MODULE)
  if (!steps) return { application: publicApplication(a) }
  const failed = await followUps(c, a, a.status, withoutMarkers(a.result), decision, a.decided_by ?? ctx.actor.id, steps)
  await finishNotices(c, a.id, failed)
  const [now] = await access.listVendorApplications({ id: a.id }, { take: 1 })
  return failed.length ? { application: publicApplication(now), notices_pending: true } : { application: publicApplication(now) }
}

async function decideLocked(c: any, req: any, b: any, ctx: any, claim: string) {
    const access = c.resolve(APP_ACCESS_MODULE)
    const [a] = await access.listVendorApplications({ id: req.params.id }, { take: 1 })
    if (!a) throw new FouladError("not_found", "Application not found")
    if (a.status !== "pending") throw new FouladError("conflict", `Application is ${a.status}`)
    const decided = { decided_by: ctx!.actor.id, decided_at: new Date(), decision_note: b.note ?? null }
    let result: any = null
    // What THIS call created (a business or a vendor): suspended again if its fenced decision write is refused and the application did not end approved.
    let undo: (() => Promise<void>) | null = null
    let undoTarget: { kind: "tenant" | "vendor"; id: string; tenantId: string } | null = null
    if (b.decision === "approve") {
      const tenants = c.resolve(TENANT_MODULE)
      // Before the business or vendor is created: an applicant whose account was deleted gets nothing, and nothing is left ownerless (the admin gets a 409, not a 401).
      if (await isAccountDeleted(c, a.applicant_user_id)) throw new FouladError("conflict", "The applicant's account has been deleted", { reason: "applicant_account_deleted" })
      // QA scope (qa-scope.ts), re-checked at decision time: a test identity never becomes an owner of a real business.
      // A vendor seat only in a QA marketplace; an own store only as a QA test business (test_business + qa_created).
      if (await isTestIdentityUser(c, a.applicant_user_id)) {
        const applicant = { type: "user" as const, id: a.applicant_user_id, scopes: "*" as const, platformAdmin: false, memberships: {} }
        if (a.kind === "own_store" && !b.test_business) {
          throw await credentialUseRefused(c, ctx!.actor, null, "applications.approve", { application_id: a.id, kind: a.kind, test_identity_applicant: true })
        }
        if (a.kind === "marketplace_vendor") await assertQaActorMayAct(c, { ...applicant, qaSession: true }, a.target_tenant_id, "applications.approve")
      }
      if (a.kind === "own_store") {
        // A business created by an earlier, failed attempt of THIS approval is reused (never a second one): it is born suspended
        // and carries the application id until its owner seat exists.
        const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const [prev] = (await pg.raw(`select handle from foulad_tenant where deleted_at is null and settings->>'approval_application_id' = ? limit 1`, [a.id])).rows
        let handle = prev?.handle ?? b.handle ?? slug(a.business_name)
        if (!prev) for (let i = 2; (await tenants.listTenants({ handle })).length; i++) handle = `${slug(a.business_name).slice(0, 36)}-${i}`
        const r: any = await provisionCompleting(c, () => provisionTenant(c, { handle, status: "suspended", settings: { [PENDING_OWNER]: true, approval_application_id: a.id }, name: a.business_name, default_locale: a.business_name_ar ? "ar" : "en" }), (st) => st.approval_application_id === a.id)
        const st: any = r.tenant.settings ?? {}
        // The business must carry THIS application: never seat an applicant on a business that belongs to someone else's approval (or to nobody's).
        if (st.approval_application_id !== a.id) throw new FouladError("conflict", "The business address was taken meanwhile. Try again", { reason: "business_collision", retryable: true })
        // Never seated or activated while its infrastructure is incomplete (decided BEFORE the seat is written).
        if (st[PENDING_OWNER] && !st.infra_complete) throw new FouladError("conflict", "The business setup is incomplete", { reason: "business_setup_incomplete" })
        let ownSeatId: string | null = null
        try {
          // qa_created: a test business created for QA on purpose; QA sessions may work in it (qa-scope.ts).
          if (b.test_business) await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true, qa_created: true } })
          // Idempotent: a retry after the seat was written (a crash before the activation or the application update) continues.
          const [have] = await tenants.listTenantMembers({ tenant_id: r.tenant.id, actor_type: "user", actor_id: a.applicant_user_id }, { take: 1 })
          if (!have) ownSeatId = (await createUserSeat(c, { tenant_id: r.tenant.id, actor_id: a.applicant_user_id, role: "owner" }))?.id ?? null
          // The business is born suspended: active only now that its owner seat exists.
          await activateOwnedTenant(c, r.tenant.id)
        } catch (e: any) {
          await suspendIfOwnerless(c, r.tenant.id, e?.details?.reason === "account_deleted" ? "owner_account_deleted_during_approval" : "approval_failed_before_owner_seat")
          if (e?.details?.reason === "account_deleted") throw new FouladError("conflict", "The applicant's account has been deleted", { reason: "applicant_account_deleted" })
          throw e
        }
        if (r.created) undoTarget = { kind: "tenant", id: r.tenant.id, tenantId: r.tenant.id }
        if (r.created) undo = async () => {
          // SUSPEND FIRST, then remove the seat THIS call wrote (by id): the business is never active without a person seat. If the suspension fails
          // the error propagates and the seat stays (active AND seated); if only the seat removal fails the business is suspended and listed.
          await tenants.updateTenants({ id: r.tenant.id, status: "suspended", settings: { ...(r.tenant.settings ?? {}), [PENDING_OWNER]: true } })
          if (ownSeatId) { try { await tenants.deleteTenantMembers([ownSeatId]) } catch { /* listed by the inspection (suspended, pending an owner, with a seat) */ } }
        }
        result = { kind: "own_store", tenant_id: r.tenant.id, handle, publishable_key: (r as any).publishable_key }
      } else {
        const mk = c.resolve(MARKETPLACE_MODULE)
        // A vendor created by an earlier, failed attempt of THIS approval is reused (never a second one).
        const prev = await vendorOfApproval(c, a.target_tenant_id, a.id)
        // Checked BEFORE anything is created: a refusal never leaves an orphan vendor. The seat of this approval's own vendor is not a refusal.
        const [existing] = await tenants.listTenantMembers({ tenant_id: a.target_tenant_id, actor_type: "user", actor_id: a.applicant_user_id }, { take: 1 })
        if (existing && !(prev && existing.vendor_id === prev.id)) throw new FouladError("conflict", "Applicant already has access to this marketplace")
        let handle = prev?.handle ?? b.handle ?? slug(a.business_name)
        if (!prev) for (let i = 2; (await mk.listVendors({ tenant_id: a.target_tenant_id, handle })).length; i++) handle = `${slug(a.business_name).slice(0, 36)}-${i}`
        // Born suspended and stamped with the application, active only after the owner seat. `vendorCreated` and `seatId` record what THIS call created.
        const vendorCreated = !prev
        const v = prev ? (await mk.listVendors({ id: prev.id }, { take: 1 }))[0] : await mk.createVendors({ tenant_id: a.target_tenant_id, handle, name: a.business_name, name_ar: a.business_name_ar, commission_rate: b.commission_rate ?? 10, contact_email: a.applicant_email, phone: a.phone, commercial_registration: a.commercial_registration, status: "suspended", metadata: { pending_owner: true, approval_application_id: a.id } })
        let seatId: string | null = null
        try {
          if (!existing) seatId = (await createUserSeat(c, { tenant_id: a.target_tenant_id, actor_id: a.applicant_user_id, role: "owner", vendor_id: v.id }))?.id ?? null
          await mk.updateVendors({ id: v.id, status: "active", metadata: { ...(v.metadata ?? {}), pending_owner: false } })
        } catch (e: any) {
          // Only what this call created is rolled back: its seat first (never a seat with a missing vendor), then its vendor; an adopted,
          // active or pre-existing vendor or seat is never touched. If the seat cannot be removed both stay for the retry.
          await rollBackVendorApproval(c, { vendorId: v.id, tenantId: a.target_tenant_id, seatId, vendorCreated })
          if (e?.details?.reason === "account_deleted") throw new FouladError("conflict", "The applicant's account has been deleted", { reason: "applicant_account_deleted" })
          throw e
        }
        if (vendorCreated) undoTarget = { kind: "vendor", id: v.id, tenantId: a.target_tenant_id }
        if (vendorCreated) undo = async () => {
          // Suspend first, then remove this call's own seat (see the own-store undo): never active without a person seat.
          await mk.updateVendors({ id: v.id, status: "suspended", metadata: { ...(v.metadata ?? {}), pending_owner: true, approval_application_id: a.id } })
          if (seatId) { try { await tenants.deleteTenantMembers([seatId]) } catch { /* listed by the inspection (suspended, pending an owner, with a seat) */ } }
        }
        result = { kind: "marketplace_vendor", tenant_id: a.target_tenant_id, vendor_id: v.id, handle, commission_rate: v.commission_rate }
      }
    }
    // The decision is committed by ONE write fenced by this caller's claim (still pending AND this claim), together with the follow-up marker
    // (all steps pending). The steps then run and the marker is reduced to the steps that failed; a crash or a double fault leaves the full
    // marker, counted by the inspection and completed by a repeated approve. A caller whose claim expired never overwrites a later decision.
    const status = b.decision === "approve" ? "approved" : "rejected"
    if (!(await commitDecision(c, { id: a.id, claim, status, result, decided_by: decided.decided_by, decided_at: decided.decided_at, decision_note: decided.decision_note }))) {
      // The slow caller's own business or vendor must not stay live for an application that ended rejected or withdrawn: it is suspended again and
      // listed as pending an owner (the inspection counts it). ONLY when the re-read status is rejected or withdrawn: never while it is still pending
      // (a later caller may be about to approve and use it), approved, or unknown.
      if (undo) {
        try {
          const [now] = await access.listVendorApplications({ id: a.id }, { take: 1 })
          if (now && (now.status === "rejected" || now.status === "withdrawn")) await undo()
        } catch (e: any) {
          // The suspension failed: the object stays ACTIVE and seated for an application that ended rejected or withdrawn. Never silent: an audit row
          // (ids and error class only, reason undo_suspend_failed) and the inspection list `active_with_rejected_or_withdrawn_application`.
          if (undoTarget) await ownerlessAlert(c, undoTarget.kind, undoTarget.id, undoTarget.tenantId, "undo_suspend_failed", errorClass(e))
          else { try { c.resolve("logger")?.error?.(`[sedra] application ${a.id}: what the call created was not suspended: ${errorClass(e)}`) } catch { /* no logger */ } }
        }
      }
      throw new FouladError("conflict", "The application was decided or withdrawn meanwhile", { reason: "application_changed" })
    }
    const failed = await followUps(c, a, status, result, b.decision, ctx!.actor.id, ["audit", "notify"])
    try { await finishNotices(c, a.id, failed) } catch (e: any) { try { c.resolve("logger")?.error?.(`[sedra] application ${a.id}: the notice marker was not updated: ${String(e?.name ?? "Error")}`) } catch { /* no logger */ } }
    const [updated] = await access.listVendorApplications({ id: a.id }, { take: 1 })
    return failed.length ? { application: publicApplication(updated), notices_pending: true } : { application: publicApplication(updated) }
}
