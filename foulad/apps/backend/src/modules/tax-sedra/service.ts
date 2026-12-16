import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { ITaxProvider, ItemTaxCalculationLine, ShippingTaxCalculationLine, TaxCalculationContext, ItemTaxLineDTO, ShippingTaxLineDTO } from "@medusajs/framework/types"
import { registeredLines, vatTaxLines } from "../../lib/foulad/vat"

/** Log tag when a business's VAT registration can't be read (alert on it). */
export const VAT_LOOKUP_FAILED = "[sedra] vat_lookup_failed"

/**
 * VAT only for VAT-registered businesses (owner directive 2026-12-01). Same rates and arithmetic as Medusa's system
 * provider (tp_system: the tax region's rates, prices exclusive, VAT added on top), but a line gets tax lines only
 * when its business has recorded a VAT registration (tenant settings.vat.registered === true):
 * - an item follows the business that owns its product (marketplace carts are decided per line);
 * - shipping follows the business whose storefront the cart or order belongs to.
 * When the business can't be read, no VAT is added (never invented). Orders already placed keep their tax lines.
 */
export default class SedraVatTaxProvider implements ITaxProvider {
  static identifier = "sedra"
  private readonly cradle: any
  private readonly lookup: typeof registeredLines

  constructor(cradle: any, _options?: unknown, lookup: typeof registeredLines = registeredLines) {
    this.cradle = cradle
    this.lookup = lookup
  }

  getIdentifier(): string {
    return SedraVatTaxProvider.identifier
  }

  async getTaxLines(itemLines: ItemTaxCalculationLine[], shippingLines: ShippingTaxCalculationLine[], _context: TaxCalculationContext): Promise<(ItemTaxLineDTO | ShippingTaxLineDTO)[]> {
    if (!itemLines.length && !shippingLines.length) return []
    try {
      const pg = this.cradle[ContainerRegistrationKeys.PG_CONNECTION]
      const registered = await this.lookup(
        pg,
        itemLines.map((l: any) => l.line_item?.product_id),
        shippingLines.map((l: any) => l.shipping_line?.id)
      )
      return vatTaxLines(itemLines as any, shippingLines as any, registered, this.getIdentifier()) as any
    } catch (e: any) {
      try {
        // Stable tag for alerting; counts only, no personal or business data.
        this.cradle[ContainerRegistrationKeys.LOGGER]?.error?.(`${VAT_LOOKUP_FAILED} items=${itemLines.length} shipping=${shippingLines.length} (no VAT added): ${String(e?.code ?? e?.name ?? "Error")}`)
      } catch {}
      return []
    }
  }
}
