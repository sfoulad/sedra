import type { MedusaContainer } from "@medusajs/framework/types"
import { auditProviderLinking } from "../lib/foulad/provider-linking-audit"

/**
 * READ-ONLY, runs once at deploy (changes nothing): historical exposure of the provider identity linking policy
 * (foulad/docs/adr/0017-provider-identity-linking-policy.md). Logs aggregates and 12-character hashed ids of the
 * potentially affected accounts, invitations and shoppers; never emails, names or raw ids. Never fails a deploy.
 */
export default async function providerLinkingAudit({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    const summary = await auditProviderLinking(container)
    log.info(`[sedra] provider linking audit (read-only, nothing changed): ${JSON.stringify(summary)}`)
  } catch (e: any) {
    log.warn(`[sedra] provider linking audit skipped: ${String(e?.message ?? e).slice(0, 200)}`)
  }
}
