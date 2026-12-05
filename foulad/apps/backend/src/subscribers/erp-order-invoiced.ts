import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { emitOrderInvoiced } from "../lib/foulad/erp/emit"

/**
 * Core to ERP outbox (ADR 0021, SEDRA_ERP_SYNC, test businesses only): an order placed or completed becomes one
 * `order.invoiced` row. Both events map to the same event id, so the second one adds nothing.
 */
export default async function erpOrderInvoiced({ event, container }: SubscriberArgs<{ id: string }>) {
  try {
    await emitOrderInvoiced(container, event.data.id, (event as any).metadata?.eventGroupId ?? null)
  } catch (e: any) {
    // Rethrown so the event bus can retry; the message names the error class only (no payload data).
    container.resolve("logger").error(`[erp] order.invoiced enqueue failed for ${event.data.id}: ${e?.name ?? "Error"}`)
    throw e
  }
}

export const config: SubscriberConfig = { event: ["order.placed", "order.completed"], context: { subscriberId: "sedra-erp-order-invoiced" } }
