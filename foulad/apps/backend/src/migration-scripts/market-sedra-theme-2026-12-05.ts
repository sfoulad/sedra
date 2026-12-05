import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { applySedraThemeToMarketplace, MARKET_THEME_APPROVAL } from "../lib/foulad/market-sedra-theme"

/**
 * One-time, owner-requested (2026-12-05): the Sedra Marketplace (foulad-market, market.sedra.one) moves to the Sedra
 * theme and is published. See applySedraThemeToMarketplace. Never fails a deploy.
 */
export default async function marketSedraTheme({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    const r = await applySedraThemeToMarketplace(container, "foulad-market")
    logger.info(`[sedra] market Sedra theme (${MARKET_THEME_APPROVAL}): ${JSON.stringify(r)}`)
  } catch (e: any) {
    logger.error(`[sedra] market Sedra theme failed (${MARKET_THEME_APPROVAL}): ${e?.message ?? e}`)
  }
}
