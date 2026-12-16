import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { emitOrderCancelled } from "../lib/foulad/erp/emit"

/** Core to ERP outbox (ADR 0021, SEDRA_ERP_SYNC, test businesses only): a canceled order becomes a full credit note (`order.cancelled`). */
export default async function erpOrderCancelled({ event, container }: SubscriberArgs<{ id: string }>) {
  try {
    await emitOrderCancelled(container, event.data.id, (event as any).metadata?.eventGroupId ?? null)
  } catch (e: any) {
    container.resolve("logger").error(`[erp] order.cancelled enqueue failed for ${event.data.id}: ${e?.name ?? "Error"}`)
    throw e
  }
}

export const config: SubscriberConfig = { event: "order.canceled", context: { subscriberId: "sedra-erp-order-cancelled" } }
