import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { FouladError } from "./errors"
import { redactDeep } from "./redact"
import type { Actor } from "./authz"

/**
 * "Request changes" on an AI or integration proposal (docs/contracts/approvals-request-changes.md).
 *
 * A manager or owner answers a pending proposal with a third decision besides approve and reject: "request_changes", with the
 * changes wanted. The original row ends as status "rejected" (an existing status, so no client has a new value to handle) and is
 * never executable again; `result.decision = "changes_requested"` and `result.requested_changes` carry the decision. Nothing runs
 * and the capability's reject hook is NOT run (the proposal is not refused, it is awaiting a revision).
 * The proposing client reads the changes in approvals.list and answers with approvals.revise, which creates a NEW pending
 * proposal through the normal pipeline (validation, policy gate, approval). One revision per request; the original's input is
 * never edited, so the history of what was proposed, asked and re-proposed stays intact.
 */
export const CHANGES_REQUESTED = "changes_requested"
/** A revision must be proposed within this time of the request for changes (same as an approval's lifetime). */
export const REVISION_WINDOW_MS = 24 * 3600 * 1000
/** Rounds of changes on one chain of proposals (the first proposal is round 0). */
export const MAX_REVISIONS = 5
/** A revision slot claimed but never completed (a crash between the claim and the link) can be taken again after this. */
const SLOT_STALE_SECONDS = 120
export const REQUESTED_CHANGES_MAX = 1000

export const isChangesRequested = (row: any) => row?.status === "rejected" && row?.result?.decision === CHANGES_REQUESTED

/** Additive fields describing the outcome and the revision chain, shared by approvals.list and the app's approvals feed. */
export function revisionView(row: any) {
  const changes = isChangesRequested(row)
  const out: Record<string, unknown> = {}
  if (changes) {
    out.outcome = CHANGES_REQUESTED
    out.requested_changes = row.result?.requested_changes ?? null
    out.revision_state = row.result?.revision_state ?? "open"
    out.revised_by = row.result?.revised_by ?? null
  }
  const of = row?.preview?.revision_of
  if (typeof of === "string") { out.revision_of = of; out.revision = row.preview.revision ?? 1 }
  return out
}

/** Atomically moves a pending approval to "rejected" with the changes requested. False when another decision won. */
export async function claimChangesRequested(container: any, id: string, decided: { decided_by: string; decided_at: Date }, changes: string): Promise<boolean> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const res = await pg.raw(
    `update foulad_approval_request set status = 'rejected', decided_by = ?, decided_at = ?,
       result = jsonb_build_object('decision', 'changes_requested', 'requested_changes', ?::text, 'revision_state', 'open'), updated_at = now()
     where id = ? and status = 'pending' and deleted_at is null and requested_by_type = 'api_client' and (expires_at is null or expires_at > now()) returning id`,
    [decided.decided_by, decided.decided_at, changes, id]
  )
  return (res?.rows?.length ?? 0) > 0
}

/** Takes the single revision slot of a request for changes. False when it is gone (already revised, in progress or not a changes request). */
async function takeSlot(container: any, id: string, tenantId: string, clientId: string): Promise<boolean> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const res = await pg.raw(
    `update foulad_approval_request set result = result || jsonb_build_object('revision_state', 'claimed', 'revision_claimed_at', now()::text), updated_at = now()
     where id = ? and tenant_id = ? and requested_by_type = 'api_client' and requested_by_id = ? and status = 'rejected' and deleted_at is null
       and result->>'decision' = 'changes_requested'
       and (result->>'revision_state' = 'open' or (result->>'revision_state' = 'claimed' and (result->>'revision_claimed_at')::timestamptz < now() - (? * interval '1 second')))
     returning id`,
    [id, tenantId, clientId, SLOT_STALE_SECONDS]
  )
  return (res?.rows?.length ?? 0) > 0
}

async function releaseSlot(container: any, id: string) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  await pg.raw(`update foulad_approval_request set result = result || jsonb_build_object('revision_state', 'open'), updated_at = now() where id = ? and result->>'revision_state' = 'claimed' and result->>'revised_by' is null`, [id])
}

/** The original request a revision would answer, or null when this caller may not see it (same answer for unknown, other business, other client). */
export async function revisableOriginal(container: any, actor: Actor, tenantId: string, vendorId: string | null | undefined, approvalId: string) {
  const gov = container.resolve(AGENT_GOVERNANCE_MODULE) as any
  const [apr] = await gov.listApprovalRequests({ id: approvalId, tenant_id: tenantId }, { take: 1 })
  if (!apr || actor.type !== "api_client" || apr.requested_by_type !== "api_client" || apr.requested_by_id !== actor.id) return null
  if (vendorId ? apr.vendor_id !== vendorId : !!apr.vendor_id) return null
  return apr
}

/**
 * Creates the revised proposal. The input goes through invoke() again as the same requester for the same capability and business,
 * so validation, plan and module gates, the business policy gate, idempotency and the approval request all apply anew; this
 * function never executes anything itself.
 */
export async function reviseProposal(container: any, actor: Actor, o: { tenantId: string; vendorId?: string | null; tenantRef: string; approvalId: string; input: unknown; reason?: string; channel?: any }) {
  const apr = await revisableOriginal(container, actor, o.tenantId, o.vendorId, o.approvalId)
  if (!apr) throw new FouladError("not_found", "Approval request not found")
  if (apr.status !== "rejected" || apr.result?.decision !== CHANGES_REQUESTED) throw new FouladError("conflict", "No changes were requested on this proposal", { reason: "changes_not_requested", status: apr.status })
  if (apr.result?.revised_by) throw new FouladError("conflict", "This proposal was already revised", { reason: "already_revised", revised_by: apr.result.revised_by })
  if (Date.now() - new Date(apr.decided_at ?? 0).getTime() > REVISION_WINDOW_MS) throw new FouladError("conflict", "The time to revise this proposal has passed. Propose it again.", { reason: "revision_window_closed" })
  const round = (Number(apr.preview?.revision) || 0) + 1
  if (round > MAX_REVISIONS) throw new FouladError("conflict", "This proposal was revised too many times. Ask the person for a new request.", { reason: "revision_limit_reached", limit: MAX_REVISIONS })
  if (!(await takeSlot(container, apr.id, o.tenantId, actor.id))) throw new FouladError("conflict", "This proposal is already being revised or was revised", { reason: "already_revised" })

  const { invoke } = require("./pipeline") as typeof import("./pipeline")
  let result: any
  try {
    result = await invoke(container, actor, { capability: apr.capability, tenant: o.tenantRef, input: o.input, idempotency_key: `revise:${apr.id}`, reason: o.reason ?? apr.reason ?? undefined }, { channel: o.channel ?? "rest" })
  } catch (e) {
    await releaseSlot(container, apr.id)
    throw e
  }
  if (!result.ok) {
    await releaseSlot(container, apr.id)
    throw new FouladError((result.error?.code as any) ?? "invalid_input", result.error?.message ?? "The revised proposal was refused", result.error?.details as any)
  }
  const gov = container.resolve(AGENT_GOVERNANCE_MODULE) as any
  const newId: string | null = result.approval_id ?? null
  if (newId) {
    const [created] = await gov.listApprovalRequests({ id: newId, tenant_id: o.tenantId }, { take: 1 })
    await gov.updateApprovalRequests({ id: newId, preview: redactDeep({ ...(created?.preview ?? {}), revision_of: apr.id, revision: round }) })
  }
  await gov.updateApprovalRequests({ id: apr.id, result: { ...(apr.result ?? {}), revision_state: "revised", revised_by: newId ?? "none", revised_at: new Date().toISOString() } })
  return { revision_of: apr.id, revision: round, status: result.status, approval_id: newId, preview: result.data?.preview ?? null, message: result.data?.message ?? null }
}
