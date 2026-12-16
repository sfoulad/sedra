import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { optimiseProductImages } from "../lib/foulad/catalog-images"

/**
 * D14: a new or updated product gets every responsive size (480/960/1600 WebP) of its imported catalog photos
 * (media/<business>/products/*) without an operator step. Background only: it never delays or fails the product write
 * (errors are logged), and the hourly repair sweep (jobs/catalog-image-repair.ts) finds anything this run missed.
 * Does nothing unless MEDIA_INGEST_URL and MEDIA_INGEST_TOKEN are set, and stops with CATALOG_IMAGES_AUTO=0.
 */
export default async function catalogImageSizes({ event, container }: SubscriberArgs<{ id: string }>) {
  const id = event.data?.id
  if (typeof id !== "string" || !id) return
  await optimiseProductImages(container, [id])
}

export const config: SubscriberConfig = { event: ["product.created", "product.updated"] }
