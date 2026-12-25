import { z } from "zod"
import { defineCapability } from "../registry"
import { confirmReceipt, previewReceipt } from "../return-receipt"

/**
 * Merchant staff confirm that a customer's returned goods physically arrived (owner decision 2026-12-23). Reuses Medusa's receive
 * workflows under the order's credit lock (lib/foulad/return-receipt.ts). People only: no AI assistant, integration, device, Sedra
 * AI or acting administrator can call it, and there is no proposal path (a person approving someone else's proposal would not have
 * seen the goods).
 */
const Id = z.string().min(3).max(64)
const Qty = z.number().int().min(0).max(100000)

defineCapability({
  name: "orders.returns.confirm_receipt",
  title: "Confirm receipt of a customer return",
  description: "Confirms that goods a customer returned physically arrived. Per order line: received_quantity goes back into stock, damaged_quantity is received but not restocked; together they must equal what the customer returned, for every line, in one receipt (a short delivery is refused: partial_receipt_unsupported; more than returned: over_receipt). Stock and the customer's credit note follow Medusa's own return receipt and the accounting flow (the credit note is created once, when every requested line has been received, and never above the invoice). Needs the per-person permission orders.returns.receive (owners hold it; others only when an owner grants it). People only: AI assistants, integrations, devices and administrators acting as a business cannot confirm a receipt. Refused with 409 already_received, over_receipt, partial_receipt_unsupported, return_canceled, order_not_returnable or receipt_in_progress. A repeat with the same idempotency_key returns the same result. Supports dry_run.",
  action: "write",
  scope: "orders:write",
  minRole: "operator",
  tenantScoped: true,
  permission: "orders.returns.receive",
  humanOnly: true,
  mcpExempt: "Physical receipt is confirmed by a person who holds the goods and the explicit permission orders.returns.receive; AI assistants cannot confirm it and there is no proposal path (owner decision 2026-12-23).",
  input: z.object({
    return_id: Id,
    lines: z.array(z.object({ item_id: Id.describe("The order line item id of the returned line"), received_quantity: Qty.default(0).describe("Arrived in good condition: goes back into stock"), damaged_quantity: Qty.default(0).describe("Arrived damaged: received, not restocked") }).strict()
      .refine((l) => l.received_quantity + l.damaged_quantity > 0, { message: "Each line needs a received or damaged quantity" })).min(1).max(100),
    location_id: Id.optional().describe("Stock location the goods go back to; needed only when the business has more than one (a customer's return has none yet)"),
    note: z.string().trim().max(500).optional().describe("Internal note kept with the receipt"),
  }).strict(),
  preview: (ctx, i) => previewReceipt(ctx, i as any),
  handler: (ctx, i) => confirmReceipt(ctx, i as any),
})
