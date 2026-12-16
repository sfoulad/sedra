import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { FouladError } from "./errors"
import { stableHash } from "./keys"

/**
 * Approver consent for price changes proposed by API clients (MCP-S-02). The approval preview records the price the
 * request was made against (`price_check`); when the approved change runs, the handler re-reads the current price and
 * refuses if it changed in the meantime, so a person never approves "10 to 8" and gets "15 to 8".
 */

/** The approval being executed: set only by the pipeline for an approved execution, never from caller input. */
export function approvalIdOf(ctx: { approvedExecution?: { approvalId: string } | null }) {
  return ctx.approvedExecution?.approvalId ?? null
}

export async function assertPriceUnchangedSinceRequest(ctx: { container: any; tenantId: string | null; approvedExecution?: { approvalId: string } | null }, capability: string, current: unknown) {
  const id = approvalIdOf(ctx)
  if (!id) return
  const [apr] = await ctx.container.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id }, { take: 1 })
  // Only the approval actually being executed for this business and capability counts.
  if (!apr || apr.tenant_id !== ctx.tenantId || apr.capability !== capability || apr.status !== "approved") return
  const was = apr.preview?.price_check
  if (was === undefined) return
  if (stableHash(was) !== stableHash(current ?? null)) {
    throw new FouladError("conflict", "The price changed since this was requested. Nothing was changed; ask for a new approval.", { reason: "price_changed" })
  }
}
