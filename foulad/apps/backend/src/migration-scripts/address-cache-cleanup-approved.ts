import type { MedusaContainer } from "@medusajs/framework/types"
import crypto from "node:crypto"
import { ADDRESS_MODULE } from "../modules/address"
import { auditBuildingCache } from "../lib/foulad/address/cache-cleanup"

/**
 * One-time, owner-approved building-cache cleanup (CORE-021, approved 2026-11-30). The production dry run
 * (migration-scripts/address-cache-audit.ts, deploy 0fd8cd9c) listed six unreferenced v1 entries by hashed id.
 * The owner approved soft-deleting exactly those six.
 *
 * Safety:
 *  - Guard: the current candidate set must be EXACTLY the approved set (same six hashes, nothing more, nothing less).
 *    Otherwise nothing is changed and "NOT applied" is logged with the reason and counts.
 *  - Only the ids whose hashes matched are soft-deleted (no second audit, so no time-of-check gap between the
 *    match and the delete). Soft delete is restorable; referenced entries, order addresses and the audit trail are
 *    untouched (see lib/foulad/address/cache-cleanup.ts for the selection rules).
 *  - Runs once: Medusa records a migration script as finished when it returns. It returns normally in every case
 *    (applied, skipped or after an error), so a skipped run is never retried; a later cleanup needs a new script and
 *    a new owner approval. Re-running it by hand is idempotent: after it applied there are no candidates left.
 *  - Logs counts and reasons only: never ids, addresses or error messages (which could quote row data).
 */
export const APPROVED_ID_HASHES = ["eda0d46241e6", "d846e62aed43", "373a5198f75c", "26868d67fde5", "4a25551b5ffb", "664d4df99d6d"]
export const hashId = (id: string) => crypto.createHash("sha256").update(id).digest("hex").slice(0, 12)

/** True only when the candidates are exactly the approved set (no duplicates, extras or missing entries). */
export function matchesApproved(candidateIds: string[], approved = APPROVED_ID_HASHES) {
  const got = new Set(candidateIds.map(hashId))
  return candidateIds.length === approved.length && got.size === approved.length && approved.every((h) => got.has(h))
}

export type ApprovedCleanupResult = {
  applied: boolean
  reason: "applied" | "no_candidates" | "candidates_differ" | "error"
  approved: number
  candidates: number
  matched: number
  soft_deleted: number
  error?: string
}

/** The cleanup itself (exported for tests). Soft-deletes exactly the matched ids, or nothing. */
export async function runApprovedCleanup(container: MedusaContainer | any, approved = APPROVED_ID_HASHES): Promise<ApprovedCleanupResult> {
  const base = { approved: approved.length, candidates: 0, matched: 0, soft_deleted: 0 }
  try {
    const { candidate_ids } = await auditBuildingCache(container)
    const approvedSet = new Set(approved)
    const matchedIds = candidate_ids.filter((id: string) => approvedSet.has(hashId(id)))
    const counts = { ...base, candidates: candidate_ids.length, matched: matchedIds.length }
    if (!candidate_ids.length) return { applied: false, reason: "no_candidates", ...counts }
    if (!matchesApproved(candidate_ids, approved)) return { applied: false, reason: "candidates_differ", ...counts }
    await container.resolve(ADDRESS_MODULE).softDeleteGeoBuildings(matchedIds)
    return { applied: true, reason: "applied", ...counts, soft_deleted: matchedIds.length }
  } catch (e: any) {
    // Fails closed: an error changes nothing and never blocks the deploy. Only the error's class/code is kept.
    return { applied: false, reason: "error", ...base, error: String(e?.code ?? e?.name ?? "Error").slice(0, 40) }
  }
}

export function describeResult(r: ApprovedCleanupResult) {
  const counts = `approved=${r.approved} candidates=${r.candidates} matched=${r.matched} soft_deleted=${r.soft_deleted}`
  return r.applied
    ? `[sedra] approved building-cache cleanup APPLIED (soft delete, restorable; runs once): ${counts}`
    : `[sedra] approved building-cache cleanup NOT applied (${r.reason}${r.error ? `: ${r.error}` : ""}; runs once, will not retry): ${counts}`
}

export default async function addressCacheCleanupApproved({ container }: { container: MedusaContainer }) {
  const logger = container.resolve("logger")
  const r = await runApprovedCleanup(container)
  if (r.applied) logger.info(describeResult(r))
  else logger.warn(describeResult(r))
}
