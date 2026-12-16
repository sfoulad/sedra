/**
 * Structured data builders (D16 criterion 2): schema.org Product, BreadcrumbList and Store, from real data only. Every
 * builder returns an object with no null, undefined, empty string or empty list anywhere (`compact`), so a product
 * without a SKU simply has no `sku` instead of `"sku": null`.
 */
export type Json = Record<string, any>

/** Removes null, undefined, "", NaN, empty arrays and empty objects, recursively. */
export function compact<T>(v: T): T | undefined {
  if (v === null || v === undefined) return undefined
  if (typeof v === "string") return (v.trim() === "" ? undefined : v) as any
  if (typeof v === "number") return (Number.isFinite(v) ? v : undefined) as any
  if (Array.isArray(v)) {
    const a = v.map((x) => compact(x)).filter((x) => x !== undefined)
    return (a.length ? a : undefined) as any
  }
  if (typeof v === "object") {
    const o = Object.fromEntries(Object.entries(v as Json).map(([k, x]) => [k, compact(x)]).filter(([, x]) => x !== undefined))
    return (Object.keys(o).length ? o : undefined) as any
  }
  return v
}

export type CrumbInput = { name: string; url: string }
export const breadcrumbJsonLd = (crumbs: CrumbInput[]): Json | undefined =>
  compact({ "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: crumbs.map((c, i) => ({ "@type": "ListItem", position: i + 1, name: c.name, item: c.url })) })

export type ProductLdInput = {
  name: string
  description?: string | null
  url: string
  images: string[]
  brand: string
  sku?: string | null
  currency: string
  offers: { sku?: string | null; price: number | null; inStock: boolean }[]
  /** The cheapest real delivery option of the store, when it has one: shown as the offer's shipping rate. */
  shipping?: { amount: number; currency: string } | null
}

export function productJsonLd(i: ProductLdInput): Json | undefined {
  const priced = i.offers.filter((o) => o.price !== null && Number.isFinite(o.price))
  const shippingDetails = i.shipping
    ? { "@type": "OfferShippingDetails", shippingRate: { "@type": "MonetaryAmount", value: i.shipping.amount, currency: i.shipping.currency.toUpperCase() }, shippingDestination: { "@type": "DefinedRegion", addressCountry: "BH" } }
    : undefined
  return compact({
    "@context": "https://schema.org",
    "@type": "Product",
    name: i.name,
    description: i.description,
    sku: i.sku ?? i.offers.find((o) => o.sku)?.sku,
    url: i.url,
    image: i.images,
    brand: { "@type": "Brand", name: i.brand },
    offers: priced.map((o) => ({
      "@type": "Offer", sku: o.sku, url: i.url, priceCurrency: i.currency.toUpperCase(), price: o.price,
      availability: o.inStock ? "https://schema.org/InStock" : "https://schema.org/OutOfStock", shippingDetails,
    })),
  })
}
