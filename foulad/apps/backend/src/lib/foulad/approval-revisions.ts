import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { FouladError } from "./errors"
import crypto from "crypto"
import { stableHash } from "./keys"
import { hasScope, readOnlyCredential, type Actor } from "./authz"
import { getCapability, resolveInputAliases } from "./registry"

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

/** Takes the single revision slot of a request for changes and returns this attempt's claim token, or null when the slot is gone. */
async function takeSlot(container: any, id: string, tenantId: string, clientId: string): Promise<string | null> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const token = crypto.randomBytes(12).toString("hex")
  const res = await pg.raw(
    `update foulad_approval_request set result = result || jsonb_build_object('revision_state', 'claimed', 'revision_claimed_at', now()::text, 'revision_claim', ?::text), updated_at = now()
     where id = ? and tenant_id = ? and requested_by_type = 'api_client' and requested_by_id = ? and status = 'rejected' and deleted_at is null
       and result->>'decision' = 'changes_requested' and result->>'revised_by' is null
       and (result->>'revision_state' = 'open' or (result->>'revision_state' = 'claimed' and (result->>'revision_claimed_at')::timestamptz < now() - (? * interval '1 second')))
     returning id`,
    [token, id, tenantId, clientId, SLOT_STALE_SECONDS]
  )
  return (res?.rows?.length ?? 0) > 0 ? token : null
}

async function releaseSlot(container: any, id: string, token: string) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  await pg.raw(`update foulad_approval_request set result = result || jsonb_build_object('revision_state', 'open'), updated_at = now() where id = ? and result->>'revision_state' = 'claimed' and result->>'revision_claim' = ? and result->>'revised_by' is null`, [id, token])
}

/** Links the original to its revision, only while this attempt still holds the claim (a retaken stale slot supersedes it). */
async function linkRevision(container: any, id: string, token: string, newId: string): Promise<boolean> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const res = await pg.raw(
    `update foulad_approval_request set result = result || jsonb_build_object('revision_state', 'revised', 'revised_by', ?::text, 'revised_at', now()::text), updated_at = now()
     where id = ? and result->>'revised_by' is null and result->>'revision_claim' = ? returning id`,
    [newId, id, token]
  )
  return (res?.rows?.length ?? 0) > 0
}

/** A revision of this request that already exists (found by its own preview.revision_of, so a lost link on the original is recovered). */
async function existingRevision(container: any, tenantId: string, originalId: string) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const res = await pg.raw(`select id, input, status from foulad_approval_request where tenant_id = ? and preview->>'revision_of' = ? and deleted_at is null and coalesce(result->>'decision', '') <> 'superseded_revision' order by created_at asc limit 1`, [tenantId, originalId])
  return (res?.rows?.[0] ?? null) as null | { id: string; input: unknown; status: string }
}

/** Withdraws a revision that lost the race for the slot (still pending only): it can never be approved. */
async function withdrawSuperseded(container: any, id: string) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  await pg.raw(`update foulad_approval_request set status = 'rejected', result = jsonb_build_object('decision', 'superseded_revision'), updated_at = now() where id = ? and status = 'pending'`, [id])
}

/** Ids of this business's requests sent back for changes, newest first (filtered in SQL, not by scanning a page of rejected rows). */
export async function changesRequestedIds(container: any, tenantId: string, o: { vendorId?: string | null; id?: string; limit: number }): Promise<string[]> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const res = await pg.raw(
    `select id from foulad_approval_request where tenant_id = ? and status = 'rejected' and deleted_at is null and result->>'decision' = 'changes_requested'
       ${o.vendorId ? "and vendor_id = ?" : ""} ${o.id ? "and id = ?" : ""} order by created_at desc limit ?`,
    [tenantId, ...(o.vendorId ? [o.vendorId] : []), ...(o.id ? [o.id] : []), o.limit]
  )
  return (res?.rows ?? []).map((r: any) => r.id)
}

/**
 * Requests for changes nobody revised within the window. One conditional update claims each (only still-open ones; a revision that
 * took the slot wins), so a revise and this sweep never both act. Returns the claimed rows for the caller to run reject hooks on.
 */
export async function claimLapsedRevisions(container: any, limit = 200): Promise<Array<{ id: string; capability: string; input: any; tenant_id: string; decided_by: string | null; requested_changes: string | null }>> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const res = await pg.raw(
    `update foulad_approval_request set result = result || jsonb_build_object('revision_state', 'lapsing'), updated_at = now()
     where id in (select id from foulad_approval_request where status = 'rejected' and deleted_at is null and result->>'decision' = 'changes_requested'
        and result->>'revision_state' = 'open' and decided_at < now() - (? * interval '1 millisecond') limit ?)
       and result->>'revision_state' = 'open'
     returning id, capability, input, tenant_id, decided_by, result->>'requested_changes' as requested_changes`,
    [REVISION_WINDOW_MS, limit]
  )
  return res?.rows ?? []
}

export async function finishLapsed(container: any, id: string, ok: boolean, hookRan: boolean) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  await pg.raw(
    `update foulad_approval_request set result = result || ?::jsonb, updated_at = now() where id = ? and result->>'revision_state' = 'lapsing'`,
    [JSON.stringify(ok ? { revision_state: "lapsed", ...(hookRan ? { reject_hook: "done" } : {}) } : { revision_state: "open" }), id]
  )
}

/**
 * approvals.revise is declared against operations:read (so connections approved earlier keep answering requests for changes)
 * and runs the ORIGINAL capability again. The scope and role of that capability are therefore checked here, first, for the
 * preview and for the real call alike: a credential that could not have proposed it is refused with the scope it lacks, before
 * anything is claimed, previewed or proposed. invoke() applies every other gate again when the revision is created.
 */
export function assertMayReviseCapability(actor: Actor, capability: string) {
  const original = getCapability(capability)
  if (!original) throw new FouladError("not_found", "Approval request not found")
  if (!hasScope(actor, original.scope)) throw new FouladError("forbidden", `Missing scope ${original.scope}`)
  if (readOnlyCredential(actor)) throw new FouladError("forbidden", "Missing scope: this connection is read only", { reason: "read_only_connection" })
}

/** The original request a revision would answer, or null when this caller may not see it (same answer for unknown, other business, other client). */
export async function revisableOriginal(container: any, actor: Actor, tenantId: string, vendorId: string | null | undefined, approvalId: string) {
  const gov = container.resolve(AGENT_GOVERNANCE_MODULE) as any
  const [apr] = await gov.listApprovalRequests({ id: approvalId, tenant_id: tenantId }, { take: 1 })
  if (!apr || actor.type !== "api_client" || apr.requested_by_type !== "api_client" || apr.requested_by_id !== actor.id) return null
  if (vendorId ? apr.vendor_id !== vendorId : !!apr.vendor_id) return null
  return apr
}

const shape = (revision_of: string, revision: number, status: string, approvalId: string | null, result: any) =>
  ({ revision_of, revision, status, approval_id: approvalId, preview: result?.data?.preview ?? null, message: result?.data?.message ?? null })

/**
 * Creates the revised proposal. The input goes through invoke() again as the same requester for the same capability and business,
 * so validation, plan and module gates, the business policy gate, idempotency and the approval request all apply anew; this
 * function never executes anything itself. The pipeline is told the result MUST be a proposal (mustPropose): a revision whose input
 * no longer needs a person's approval (a part-gated capability, e.g. a variant update without a price change) is refused with
 * `revision_not_gated`, never run. The link to the original is written in the same create as the new approval, and a repeat of the
 * same revision returns the existing one.
 */
export async function reviseProposal(container: any, actor: Actor, o: { tenantId: string; vendorId?: string | null; tenantRef: string; approvalId: string; input: unknown; reason?: string; channel?: any }) {
  const apr = await revisableOriginal(container, actor, o.tenantId, o.vendorId, o.approvalId)
  if (!apr) throw new FouladError("not_found", "Approval request not found")
  assertMayReviseCapability(actor, apr.capability)
  if (apr.status !== "rejected" || apr.result?.decision !== CHANGES_REQUESTED) throw new FouladError("conflict", "No changes were requested on this proposal", { reason: "changes_not_requested", status: apr.status })
  const round = (Number(apr.preview?.revision) || 0) + 1
  // The stored revision holds the input under the capability's own keys; the one sent now may use the name an assistant offers for a
  // key (input_aliases), so it is resolved the same way before the two are compared.
  const cap = getCapability(apr.capability)
  const comparable = cap ? resolveInputAliases(cap, o.input).input : o.input
  const sameInput = (existing: { input: unknown }) => stableHash(existing.input) === stableHash(comparable)
  // Already revised (or the link was lost): the same revision again returns it; a different one is a conflict that names it.
  const prior = await existingRevision(container, o.tenantId, apr.id)
  if (prior || apr.result?.revised_by) {
    if (prior && sameInput(prior)) return { ...shape(apr.id, round, "pending_approval", prior.id, null), replayed: true }
    throw new FouladError("conflict", "This proposal was already revised", { reason: "already_revised", revised_by: prior?.id ?? apr.result?.revised_by })
  }
  if (Date.now() - new Date(apr.decided_at ?? 0).getTime() > REVISION_WINDOW_MS) throw new FouladError("conflict", "The time to revise this proposal has passed. Propose it again.", { reason: "revision_window_closed" })
  if (round > MAX_REVISIONS) throw new FouladError("conflict", "This proposal was revised too many times. Ask the person for a new request.", { reason: "revision_limit_reached", limit: MAX_REVISIONS })
  const token = await takeSlot(container, apr.id, o.tenantId, actor.id)
  if (!token) throw new FouladError("conflict", "This proposal is already being revised or was revised", { reason: "already_revised" })

  const { invoke } = require("./pipeline") as typeof import("./pipeline")
  let result: any
  try {
    result = await invoke(container, actor, { capability: apr.capability, tenant: o.tenantRef, input: o.input, idempotency_key: `revise:${apr.id}`, reason: o.reason ?? apr.reason ?? undefined }, { channel: o.channel ?? "rest", mustPropose: { revisionOf: apr.id, round } })
  } catch (e) {
    await releaseSlot(container, apr.id, token)
    throw e
  }
  if (!result.ok) {
    await releaseSlot(container, apr.id, token)
    throw new FouladError((result.error?.code as any) ?? "invalid_input", result.error?.message ?? "The revised proposal was refused", result.error?.details as any)
  }
  const newId: string | null = result.approval_id ?? null
  if (!newId || result.status !== "pending_approval") {
    // Defence in depth: mustPropose guarantees a proposal; anything else is never reported as one.
    await releaseSlot(container, apr.id, token)
    throw new FouladError("conflict", "The revised proposal did not need a person's approval and was not proposed", { reason: "revision_not_gated" })
  }
  if (!(await linkRevision(container, apr.id, token, newId))) {
    // A retaken stale slot (or a repeat) holds the claim now: this proposal must never be approvable beside the linked one.
    const [latest] = await (container.resolve(AGENT_GOVERNANCE_MODULE) as any).listApprovalRequests({ id: apr.id }, { take: 1 })
    if (latest?.result?.revised_by === newId) return { ...shape(apr.id, round, "pending_approval", newId, result), replayed: true }
    await withdrawSuperseded(container, newId)
    throw new FouladError("conflict", "This proposal was already revised", { reason: "already_revised", revised_by: latest?.result?.revised_by ?? null })
  }
  return shape(apr.id, round, result.status, newId, result)
}
