import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { Modules, PaymentWebhookEvents } from "@medusajs/framework/utils"
import { isLockLost, onLockLost, withoutEnvelope } from "../lib/foulad/payment-webhook-retry"
import { asSedraWebhook, processWebhookAction } from "../lib/foulad/payment-webhook-lock"
import { installPaymentCaptureGuard, withCaptureContext } from "../lib/foulad/payment-capture-guard"

/**
 * The only handler of `payment.webhook_received` that changes financial state (payment-webhook-lock.ts explains why and how the
 * stock subscriber is left inert). Signature validation is the provider's (unchanged); the workflow runs under the canonical
 * per-order and per-payment locks. A webhook that loses the lock (the retryable 409 `refund_in_progress` after the 4 s wait) is
 * re-emitted with an increasing delay and, if the last re-emit loses too, logged and audited (payment-webhook-retry.ts); nothing
 * was changed in either case. Every other failure is rethrown so the event bus retries the event; nothing is swallowed.
 */
export default async function paymentWebhookLocked({ event, container }: SubscriberArgs<any>) {
  const data = event.data
  const input: any = { ...withoutEnvelope(data) } // a copy: `data` is re-emitted as received if the lock is lost
  if (input?.payload?.rawData?.type === "Buffer") input.payload = { ...input.payload, rawData: Buffer.from(input.payload.rawData.data) }
  const processed: any = await asSedraWebhook(() => (container.resolve(Modules.PAYMENT) as any).getWebhookActionAndData(input))
  // The capture inside the workflow runs through the capture guard (payment-capture-guard.ts): it joins the order and payment locks taken here, writes the
  // intent row before the provider is asked, and collapses a redelivery into the first capture. No second webhook lock.
  installPaymentCaptureGuard(container)
  try {
    await withCaptureContext({ entryPoint: "webhook" }, () => processWebhookAction(container, processed))
  } catch (e: any) {
    const sessionId = processed?.data?.session_id ?? null
    if (isLockLost(e)) {
      await onLockLost(container, data, sessionId)
      return
    }
    // Operational log only: ids and the reason, never the payload, headers or credentials.
    container.resolve("logger").warn(`[payment-webhook] session ${sessionId ?? "?"} not processed (${e?.details?.reason ?? e?.name ?? "error"}); the event will be retried`)
    throw e
  }
}

export const config: SubscriberConfig = { event: PaymentWebhookEvents.WebhookReceived, context: { subscriberId: "sedra-payment-webhook-locked" } }
