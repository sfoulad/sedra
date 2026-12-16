import { ModuleProvider, Modules } from "@medusajs/framework/utils"
import SedraVatTaxProvider from "./service"

/** Sedra VAT provider: tp_sedra_vat (registered in medusa-config.ts; the Bahrain tax region is switched to it separately). */
export default ModuleProvider(Modules.TAX, { services: [SedraVatTaxProvider] })
