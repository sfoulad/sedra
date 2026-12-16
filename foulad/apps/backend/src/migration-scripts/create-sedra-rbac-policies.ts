import { createRbacPoliciesWorkflow } from "@medusajs/medusa/core-flows"
import { MedusaModule } from "@medusajs/framework/modules-sdk"
import type { ExecArgs } from "@medusajs/framework/types"
import { buildPolicies, ContainerRegistrationKeys, defineFileConfig, Modules } from "@medusajs/framework/utils"
import { SEDRA_POLICY_RESOURCES } from "../types/rbac"

/**
 * Creates the RBAC policies for Sedra's own admin resources (src/types/rbac.ts) so they can be added to roles.
 * Existing policies are left untouched. Skipped while the RBAC module is not installed (today).
 */
export default async function createSedraRbacPolicies({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const rbac = container.resolve(Modules.RBAC)
  const policies = buildPolicies({ resource: SEDRA_POLICY_RESOURCES })
  const existing = await rbac.listRbacPolicies({ key: policies.map((p) => p.key) }, { select: ["key"] })
  const have = new Set(existing.map((p: any) => p.key))
  const missing = policies.filter((p) => !have.has(p.key))
  if (!missing.length) return
  await createRbacPoliciesWorkflow(container).run({ input: { policies: missing } })
  logger.info(`Created Sedra RBAC policies: ${missing.map((p) => p.key).join(", ")}`)
}

defineFileConfig({ isDisabled: () => !MedusaModule.isInstalled(Modules.RBAC) })
