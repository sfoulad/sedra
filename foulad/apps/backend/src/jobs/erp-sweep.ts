import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { erpSyncEnabled } from "../lib/foulad/erp/outbox"
import { sweepAndReconcile } from "../lib/foulad/erp/sweep"
import { supersedeIntegrity } from "../lib/foulad/erp/supersede-integrity"

/**
 * Catch-up sweep and reconciliation for the Core to ERP outbox (ADR 0021): re-enqueues source facts (orders, captures,
 * cancellations, returns, refunds, master data) whose subscriber enqueue failed, and compares applied rows with ERP's own
 * records. On by default (kill switch SEDRA_DISABLE_ERP_SYNC, feature-flags.ts). Idempotent: a fact that has an outbox row is never touched.
 */
async function erpSweep(container: MedusaContainer) {
  if (!erpSyncEnabled()) return
  await withHeartbeat(container, "sedra-erp-sweep", async () => {
    const r: any = await sweepAndReconcile(container)
    // One count-only line when the feed or the inbound reconciliation did anything (the evidence of a live check).
    if (r?.feed?.applied || r?.feed?.refused || r?.inbound?.mismatch || r?.inbound?.erp_missing || r?.inbound?.totals_mismatch || r?.reconcile_mismatch) {
      try { (container as any).resolve("logger")?.info?.(`[erp] sweep ${JSON.stringify({ feed: r.feed, inbound: r.inbound, reconcile_mismatch: r.reconcile_mismatch })}`) } catch { /* logging never fails the job */ }
    }
    // Read-only detection of supersessions that are not whole (earlier code, out-of-band edits); a count-only line, nothing is changed here (supersede-integrity.ts).
    try {
      const d = await supersedeIntegrity(container)
      if (d.damaged) (container as any).resolve("logger")?.warn?.(`[erp] supersession integrity ${JSON.stringify(d.counts)}`)
    } catch { /* detection never fails the sweep */ }
    return r
  })
}

export default scheduledJob(erpSweep)

export const config = { name: "sedra-erp-sweep", schedule: "*/10 * * * *" }
