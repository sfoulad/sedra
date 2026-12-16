import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { notifyCustomerRequest } from "../lib/foulad/customer-request-notify"

/**
 * A shopper filed a cancellation or return request (account-center.ts requestOnOrder emits foulad.customer.request):
 * the business's team is notified once, from the assigned specialist (sales for cancellation, support for returns).
 * Best-effort: a failure never affects the shopper's request, which stays visible in orders.customer_requests.list.
 */
export default async function customerRequests({ event, container }: SubscriberArgs<any>) {
  try {
    await notifyCustomerRequest(container, event.data ?? {})
  } catch (e: any) {
    container.resolve("logger")?.warn?.(`[sedra] customer request notification failed: ${e?.message ?? e}`)
  }
}

export const config: SubscriberConfig = { event: "foulad.customer.request" }
