import { persistedTaxRate } from "./external-refund-event"

/**
 * Per-line tax treatment of `order.invoiced` (contracts issue 39, "per-line tax treatment on order.invoiced", proposal v1).
 *
 * Each invoiced line MAY carry `tax_class` (standard | zero | exempt) and `rate` (percent decimal string, 2 places), together or
 * not at all. They are derived from the order's PERSISTED Medusa tax lines, i.e. what the customer was actually charged, never
 * from current product data and never invented:
 *
 *   total rate of the persisted tax lines > 0                  -> standard, that rate
 *   tax lines present, every rate 0, code or name marks it     -> exempt, 0.00
 *   tax lines present, every rate 0, anything else             -> zero, 0.00
 *   no persisted tax line (business not VAT registered, or Core added none) -> unknown: neither field (Core never states a
 *   class it did not apply)
 *
 * OFF by default (SEDRA_ERP_LINE_TAX_CLASS); with the flag off the invoice is byte-identical to what it was. Held until ERP
 * confirms the two optional line fields (docs/contracts/erp-gateway.md). The product master (`product.upserted`) stays
 * `tax_class: standard`: Core has no product tax class (roadmap TXR-21), and the invoice line, not the item master, is the
 * authority for the class a sale was made under.
 */
export const LINE_TAX_CLASS_ENV = "SEDRA_ERP_LINE_TAX_CLASS"
export const lineTaxClassEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(1|true|on|yes)$/i.test(String(env[LINE_TAX_CLASS_ENV] ?? "").trim())

/** Added to ORDER_FIELDS only when the flag is on. Medusa's order tax line has `code`, `description` and `rate` (no `name`). */
export const LINE_TAX_ORDER_FIELDS_EXTRA = [
  "items.tax_lines.code", "items.tax_lines.description", "items.tax_lines.rate",
  "shipping_methods.tax_lines.code", "shipping_methods.tax_lines.description", "shipping_methods.tax_lines.rate",
]

export const LINE_TAX_CLASSES = ["standard", "zero", "exempt"] as const
export type LineTaxClass = (typeof LINE_TAX_CLASSES)[number]
export type LineTaxTreatment = { tax_class: LineTaxClass; rate: string }

const EXEMPT_RE = /exempt/i

/** The treatment of one line from its persisted tax lines, or null (unknown: send neither field). Pure. */
export function lineTaxTreatment(taxLines: any[] | undefined | null): LineTaxTreatment | null {
  const lines = (Array.isArray(taxLines) ? taxLines : []).filter((t) => t && t.rate !== undefined && t.rate !== null)
  const rate = persistedTaxRate(lines)
  if (rate === null) return null
  if (/[1-9]/.test(rate)) return { tax_class: "standard", rate }
  const marked = lines.some((t) => EXEMPT_RE.test(String(t.code ?? "")) || EXEMPT_RE.test(String(t.name ?? "")) || EXEMPT_RE.test(String(t.description ?? "")))
  return { tax_class: marked ? "exempt" : "zero", rate: "0.00" }
}

/** Contract mirror of the two optional line fields: the first violated rule as `field: reason`, or null. */
export function lineTaxViolation(l: any, at: string): string | null {
  const hasClass = l.tax_class !== undefined, hasRate = l.rate !== undefined
  if (!hasClass && !hasRate) return null
  if (hasClass !== hasRate) return `${at}: tax_class and rate come together`
  if (!(LINE_TAX_CLASSES as readonly string[]).includes(l.tax_class)) return `${at}.tax_class: invalid`
  if (typeof l.rate !== "string" || !/^\d+\.\d{2}$/.test(l.rate)) return `${at}.rate: decimal string expected`
  if (l.tax_class === "standard" ? !/[1-9]/.test(l.rate) : /[1-9]/.test(l.rate)) return `${at}.rate: inconsistent with tax_class`
  return null
}
