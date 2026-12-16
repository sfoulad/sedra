import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { emitPaymentCaptured } from "../lib/foulad/erp/emit"

/** Core to ERP outbox (ADR 0021, SEDRA_ERP_SYNC, test businesses only): a captured payment becomes `payment.captured`. */
export default async function erpPaymentCaptured({ event, container }: SubscriberArgs<{ id: string }>) {
  try {
    await emitPaymentCaptured(container, event.data.id, (event as any).metadata?.eventGroupId ?? null)
  } catch (e: any) {
    container.resolve("logger").error(`[erp] payment.captured enqueue failed for ${event.data.id}: ${e?.name ?? "Error"}`)
    throw e
  }
}

export const config: SubscriberConfig = { event: "payment.captured", context: { subscriberId: "sedra-erp-payment-captured" } }
