import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { inventoryEmitterEnabled, recordFulfilment, recordFulfilmentCanceled, recordReturnReceived } from "../lib/foulad/erp/inventory-movement"

/**
 * Inventory movement ledger (SEDRA_ERP_INVENTORY_EMITTER, default off): a fulfilment, a cancelled fulfilment and a received return
 * become insert-only movements (lib/foulad/erp/inventory-movement.ts). Flag off: returns before touching anything. Idempotent per
 * source, so the event bus may redeliver. Nothing is sent to ERP (the outbox rows are held while the wire names are unconfirmed).
 * `order.invoiced` and its stock posting are not involved.
 */
export default async function erpInventoryMovement({ event, container }: SubscriberArgs<{ order_id?: string; fulfillment_id?: string; return_id?: string }>) {
  if (!inventoryEmitterEnabled()) return
  const d = event.data ?? {}
  try {
    if (event.name === "order.fulfillment_created" && d.order_id && d.fulfillment_id) await recordFulfilment(container, d.order_id, d.fulfillment_id)
    else if (event.name === "order.fulfillment_canceled" && d.order_id && d.fulfillment_id) await recordFulfilmentCanceled(container, d.order_id, d.fulfillment_id)
    else if (event.name === "order.return_received" && d.order_id && d.return_id) await recordReturnReceived(container, d.order_id, d.return_id)
  } catch (e: any) {
    // Rethrown so the event bus retries; the message names the error class only.
    container.resolve("logger").error(`[erp] inventory movement not recorded for ${event.name}: ${e?.name ?? "Error"}`)
    throw e
  }
}

export const config: SubscriberConfig = { event: ["order.fulfillment_created", "order.fulfillment_canceled", "order.return_received"], context: { subscriberId: "sedra-erp-inventory-movement" } }
