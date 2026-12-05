import { z } from "zod"
import { defineCapability } from "../registry"
import { rebuildUnbuilt } from "../erp/emit"
import { erpSyncStatus, previewRetryFailed, retryFailedErpEvents } from "../erp/outbox"
import { requestProvisioningAgain } from "../erp/provision"
import { erpBusinessOf } from "../erp/business"

/**
 * Accounting sync with the ERP ledger (ADR 0021), behind SEDRA_ERP_SYNC (unlisted and refused while it is off).
 * Merchant scope: the business's own managers and owners (and platform admins, who hold owner in any business).
 * MCP parity: both are MCP tools when the flag is on; retry_failed is sensitive, so every caller (person or AI)
 * gets an approval request that a manager or owner decides in the Sedra app.
 */
// Deterministic ERP event ids (lib/foulad/erp/events.ts): <prefix>_<source id>:<fact or version>, e.g. ord_order_01..:invoiced, ref_..:refunded, prd_..:v2.
const eventId = z.string().min(8).max(96).regex(/^(ord|pay|ret|ref|psp|cb|prd|cus|prof|pur|ppay|bnk)_[A-Za-z0-9_.-]+:(invoiced|captured|cancelled|returned|refunded|deposit|settled|opened|paid|cleared|v[0-9]{1,9})$/)

defineCapability({
  name: "accounting.sync_status",
  title: "Accounting sync status",
  description: "Shows whether the business's sales are reaching its accounting ledger: the ledger provisioning state (none, requested, provisioning, ready, suspended, failed) and step, the financial event outbox counts (pending, sent, applied, dead letter, blocked by a dead letter), the reconciliation counts against the ledger (matched, mismatch, missing) and the last error reason code. Read-only; contains no customer data.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  feature: "erp_sync",
  input: z.object({}).strict(),
  handler: async (ctx) => erpSyncStatus(ctx.container, ctx.tenantId!),
})

defineCapability({
  name: "accounting.retry_failed",
  title: "Retry failed accounting events",
  description: "Puts the business's dead-lettered accounting events (all, or the listed event ids) back in the outbox for delivery, and asks for the ledger to be provisioned again when its setup failed. Always needs a manager's or owner's approval in the Sedra app; the ledger never posts an event twice.",
  action: "sensitive",
  // No accounting write scope exists; re-delivering order and payment events is an orders write.
  scope: "orders:write",
  minRole: "manager",
  tenantScoped: true,
  feature: "erp_sync",
  input: z.object({ event_ids: z.array(eventId).max(100).optional() }).strict(),
  preview: async (ctx, input) => ({
    ...(await previewRetryFailed(ctx.container, ctx.tenantId!, input.event_ids)),
    would_request_provisioning: !input.event_ids?.length && (await erpBusinessOf(ctx.container, ctx.tenantId!))?.state === "failed",
  }),
  handler: async (ctx, input) => {
    const r = await retryFailedErpEvents(ctx.container, ctx.tenantId!, input.event_ids, { rebuild: rebuildUnbuilt })
    // A failed ledger setup is requested again only by a call without a list of events (the whole business).
    const provisioning = input.event_ids?.length ? false : await requestProvisioningAgain(ctx.container, ctx.tenantId!)
    return { ...r, provisioning_requested: provisioning }
  },
})
