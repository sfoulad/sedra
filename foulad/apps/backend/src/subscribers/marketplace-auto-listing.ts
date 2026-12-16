import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { reconcileProductListing } from "../lib/foulad/participation"

/**
 * An approved marketplace participant's published products are listed automatically: a product that becomes published
 * is listed, one that stops being published or is deleted is unpublished from the marketplace. Listings an operator
 * rejected or unpublished are never relisted. Does nothing for a business that takes no part in a marketplace, and
 * never fails the product write (errors are logged).
 */
export default async function marketplaceAutoListing({ event, container }: SubscriberArgs<{ id: string }>) {
  const id = event.data?.id
  if (typeof id !== "string" || !id) return
  try {
    await reconcileProductListing(container, id)
  } catch (e: any) {
    container.resolve("logger")?.warn?.(`marketplace auto-listing failed for ${id}: ${e?.message ?? e}`)
  }
}

export const config: SubscriberConfig = { event: ["product.created", "product.updated", "product.deleted"] }
