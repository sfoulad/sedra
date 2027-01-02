import { withNumerals, type Numerals } from "./numerals"
import { currencyDecimals } from "./money-precision"

/**
 * Truthful claims for generated websites (no imports, so it stays unit-testable). A feature text states only what
 * the business's real data supports.
 */
const fmt = (n: number, cur: string) => `${n.toFixed(currencyDecimals(cur))} ${cur.toUpperCase()}`

/**
 * The "Home delivery" feature text, from the business's enabled delivery options. Only options with a real price
 * count: an option without a price (amount null) is never turned into a "Free delivery" claim. "Free delivery"
 * appears only when every priced option costs 0; when some are free and some are not, the text says a free option
 * exists.
 */
export function deliveryFeature(delivery: { amount?: number | null; currency_code?: string | null }[], cur: string, numerals: Numerals = "latin") {
  // Amounts in another currency are never mixed into the "from" price.
  const priced = delivery.filter((d) => !d.currency_code || d.currency_code.toLowerCase() === cur.toLowerCase()).map((d) => d.amount).filter((a): a is number => typeof a === "number" && Number.isFinite(a))
  const title = { en: "Home delivery", ar: "توصيل للمنازل" }
  if (!priced.length) return { icon: "delivery", title, text: { en: "Delivery to your address", ar: "التوصيل إلى عنوانك" } }
  const min = Math.min(...priced)
  if (min > 0) return { icon: "delivery", title, text: { en: `Delivery from ${fmt(min, cur)}`, ar: `التوصيل ابتداءً من ${withNumerals(fmt(min, cur), numerals)}` } }
  if (priced.every((a) => a === 0)) return { icon: "delivery", title, text: { en: "Free delivery", ar: "توصيل مجاني" } }
  return { icon: "delivery", title, text: { en: "Free delivery option available", ar: "يتوفر خيار توصيل مجاني" } }
}

/** The "Pickup available" feature text. The Arabic text never falls back to the English pickup name. */
export function pickupFeature(p: { name: string; name_ar?: string | null; pickup?: { name?: string } | null }) {
  return { icon: "pickup", title: { en: "Pickup available", ar: "الاستلام متاح" }, text: { en: p.pickup?.name ?? p.name, ar: p.name_ar || "استلام من المتجر" } }
}

