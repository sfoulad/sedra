import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { emitOrderReturned } from "../lib/foulad/erp/emit"

/** Core to ERP outbox (ADR 0021, SEDRA_ERP_SYNC, test businesses only): a received return becomes a credit note (`order.returned`). */
export default async function erpOrderReturned({ event, container }: SubscriberArgs<{ order_id: string; return_id: string }>) {
  try {
    await emitOrderReturned(container, event.data.order_id, event.data.return_id, (event as any).metadata?.eventGroupId ?? null)
  } catch (e: any) {
    container.resolve("logger").error(`[erp] order.returned enqueue failed for ${event.data.return_id}: ${e?.name ?? "Error"}`)
    throw e
  }
}

export const config: SubscriberConfig = { event: "order.return_received", context: { subscriberId: "sedra-erp-order-returned" } }
