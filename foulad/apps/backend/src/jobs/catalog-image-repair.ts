import type { MedusaContainer } from "@medusajs/framework/types"
import { repairCatalogImages } from "../lib/foulad/catalog-images"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"

/**
 * D14 repair sweep: hourly, makes any catalog photo size still missing for products changed in the last 48 hours; the
 * 03:xx UTC run checks the whole catalog. Reuses lib/foulad/catalog-images.ts (the same code as the product subscriber
 * and the operator script). Additive writes only (derived -w<width>.webp keys); a no-op without the media ingest.
 */
async function catalogImageRepairJob(container: MedusaContainer) {
  await withHeartbeat(container, "catalog-image-repair", () => repairCatalogImages(container))
}

export default scheduledJob(catalogImageRepairJob)

export const config = { name: "foulad-catalog-image-repair", schedule: "23 * * * *" }
