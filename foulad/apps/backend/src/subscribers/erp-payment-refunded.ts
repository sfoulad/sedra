import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { emitPaymentRefunded } from "../lib/foulad/erp/emit"

/** Core to ERP outbox (ADR 0021, SEDRA_ERP_SYNC, test businesses only): each refund of a payment becomes `payment.refunded` (after its credit note). */
export default async function erpPaymentRefunded({ event, container }: SubscriberArgs<{ id: string }>) {
  try {
    await emitPaymentRefunded(container, event.data.id, (event as any).metadata?.eventGroupId ?? null)
  } catch (e: any) {
    container.resolve("logger").error(`[erp] payment.refunded enqueue failed for ${event.data.id}: ${e?.name ?? "Error"}`)
    throw e
  }
}

export const config: SubscriberConfig = { event: "payment.refunded", context: { subscriberId: "sedra-erp-payment-refunded" } }
