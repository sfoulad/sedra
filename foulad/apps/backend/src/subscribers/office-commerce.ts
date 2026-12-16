import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { COMMERCE_EVENTS, recordCommerceEvent } from "../lib/foulad/office-commerce"

/** Living Office commerce events (lib/foulad/office-commerce.ts). Best-effort: never affects the commerce operation. */
export default async function officeCommerce({ event, container }: SubscriberArgs<any>) {
  try {
    await recordCommerceEvent(container, event.name, event.data)
  } catch (e: any) {
    container.resolve("logger")?.warn?.(`[living-office] commerce event ${event.name} not recorded: ${e?.message ?? e}`)
  }
}

export const config: SubscriberConfig = { event: Object.keys(COMMERCE_EVENTS) }
