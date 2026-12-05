import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { syncCustomDomains } from "../lib/foulad/website"

/**
 * Custom domains on Cloudflare for SaaS: every 10 minutes, looks at each custom domain that is still waiting (pending
 * verification, verified, or provisioning) and updates ownership verification, certificate (SSL) status and the active
 * status from Cloudflare, with the validation errors translated for the merchant (en, ar). A domain becomes active only when
 * Cloudflare reports both the hostname and the certificate active. Rows that are active, failed or removed are not read.
 */
async function customDomainSync(container: MedusaContainer) {
  await withHeartbeat(container, "custom-domain-sync", () => syncCustomDomains(container))
}

export default scheduledJob(customDomainSync)

export const config = { name: "sedra-custom-domain-sync", schedule: "*/10 * * * *" }
