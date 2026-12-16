/**
 * Product listing rules (D16 criterion 1), pure and unit-tested: 24 per page, a server-side sort across the whole
 * result (never per page), the in-stock filter, and the page numbers to show.
 */
export const PER_PAGE = 24
export type Sort = "newest" | "price_low" | "price_high"

export const parseSort = (v: unknown): Sort => (v === "price_low" || v === "price_high" ? v : "newest")
/** Page number from the query string: a positive integer, else 1 (never NaN, never beyond a sane bound). */
export const parsePage = (v: unknown): number => {
  const n = Number.parseInt(String(v ?? ""), 10)
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 1000) : 1
}

/**
 * Orders the whole result (never one page). In-stock products come before sold-out ones in every order (SFX-05, D16
 * criterion 8). Inside each group: `newest` keeps the order given (Core's best match, newest first); a price sort is
 * exactly by price, ties keeping the given order, products without a price last.
 */
export function sortListing<T>(list: T[], sort: Sort, priceOf: (p: T) => number | null, soldOut: (p: T) => boolean): T[] {
  const group = (items: T[]) => {
    if (sort === "newest") return items
    const dir = sort === "price_low" ? 1 : -1
    return items
      .map((p, i) => ({ p, i, v: priceOf(p) }))
      .sort((a, b) => (a.v === null ? 1 : b.v === null ? -1 : (a.v - b.v) * dir) || a.i - b.i)
      .map((x) => x.p)
  }
  return [...group(list.filter((p) => !soldOut(p))), ...group(list.filter((p) => soldOut(p)))]
}

/** One page of a list, with the totals the pager needs; a page past the end is the last page. */
export function pageOf<T>(list: T[], page: number, per = PER_PAGE) {
  const pages = Math.max(1, Math.ceil(list.length / per))
  const current = Math.min(page, pages)
  return { items: list.slice((current - 1) * per, current * per), page: current, pages, total: list.length }
}

/**
 * What the storefront does with products that cannot be bought now (website setting `catalog.unavailable_products`).
 * "show" (also when the setting is absent or unknown) is the behaviour before the setting existed: available first in
 * listings, hand-picked collections keep the merchant's order. "end": sold-out products come after the available ones on
 * every surface. "hide": they are left out of listings, search, rails and recommendations (a direct product URL still
 * works, and checkout still refuses unavailable stock; nothing here touches real stock).
 */
export type UnavailablePolicy = "hide" | "end" | "show"
export const unavailablePolicy = (site: any): UnavailablePolicy => {
  const v = site?.catalog?.unavailable_products
  return v === "hide" || v === "end" ? v : "show"
}
export function applyUnavailable<T>(list: T[], policy: UnavailablePolicy, soldOut: (p: T) => boolean): T[] {
  if (policy === "show") return list
  const ok = list.filter((p) => !soldOut(p))
  return policy === "hide" ? ok : [...ok, ...list.filter(soldOut)]
}
