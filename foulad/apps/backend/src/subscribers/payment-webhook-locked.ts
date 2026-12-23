import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { Modules, PaymentWebhookEvents } from "@medusajs/framework/utils"
import { asSedraWebhook, processWebhookAction } from "../lib/foulad/payment-webhook-lock"

/**
 * The only handler of `payment.webhook_received` that changes financial state (payment-webhook-lock.ts explains why and how the
 * stock subscriber is left inert). Signature validation is the provider's (unchanged); the workflow runs under the canonical
 * per-order and per-payment locks. A failure (including the retryable 409 `refund_in_progress` after the 4 s wait) is rethrown
 * so the event bus retries the event; nothing is swallowed.
 */
export default async function paymentWebhookLocked({ event, container }: SubscriberArgs<any>) {
  const input = event.data
  if (input?.payload?.rawData?.type === "Buffer") input.payload.rawData = Buffer.from(input.payload.rawData.data)
  const processed: any = await asSedraWebhook(() => (container.resolve(Modules.PAYMENT) as any).getWebhookActionAndData(input))
  try {
    await processWebhookAction(container, processed)
  } catch (e: any) {
    // Operational log only: ids and the reason, never the payload, headers or credentials.
    container.resolve("logger").warn(`[payment-webhook] session ${processed?.data?.session_id ?? "?"} not processed (${e?.details?.reason ?? e?.name ?? "error"}); the event will be retried`)
    throw e
  }
}

export const config: SubscriberConfig = { event: PaymentWebhookEvents.WebhookReceived, context: { subscriberId: "sedra-payment-webhook-locked" } }
