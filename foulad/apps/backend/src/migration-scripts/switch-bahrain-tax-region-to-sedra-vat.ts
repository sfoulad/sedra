import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { SEDRA_TAX_PROVIDER_ID, switchBahrainToSedraVat } from "../lib/foulad/provision"
import { recalcOpenCarts } from "../lib/foulad/vat"

/**
 * Release 2 of VAT by registration status (owner directive 2026-12-01). The Bahrain tax region switches from
 * tp_system to the Sedra VAT provider (tp_sedra_vat, registered by the previous release), so VAT is charged only for
 * businesses that recorded a VAT registration. No business is registered by this script. The rate and its rules are
 * unchanged and tax lines on placed orders are not touched; open Bahrain carts are recalculated (capped) so none
 * completes with VAT priced under the old rule.
 *
 * Named apart from use-sedra-vat-tax-provider (an earlier draft that swallowed errors), so an environment that ran
 * that draft still runs this one. Idempotent. A failed switch throws, so the script is not recorded as run and is retried on the next start.
 * Rollback past this release: see docs/deployment.md (revert the region to tp_system first).
 */
export default async function switchBahrainTaxRegionToSedraVat({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const changed = await switchBahrainToSedraVat(container)
  logger.info(`[sedra] vat_tax_region_switched regions=${changed.length} provider=${SEDRA_TAX_PROVIDER_ID}`)
  // Recalculation failures are logged, not thrown: the switch is what must not be lost (open carts are also
  // recalculated on their next change).
  try {
    await recalcOpenCarts(container, "all")
  } catch (e: any) {
    logger.error(`[sedra] vat_open_carts_recalc_failed scope=all: ${String(e?.code ?? e?.name ?? "Error")}`)
  }
}
