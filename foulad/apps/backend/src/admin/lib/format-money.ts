/**
 * Formats a money amount for the dashboard. Intl.NumberFormat throws a RangeError for anything that is not a valid currency
 * code, and reports now carry the explicit `unknown_currency` group (null, empty or malformed codes): that group, and any other
 * invalid code, is shown as the plain amount with a text label and never throws, so one odd order cannot blank the page.
 */
export function formatMoney(n: number | string | null | undefined, cur: string | null | undefined = "bhd"): string {
  if (n === null || n === undefined) return "–"
  const code = String(cur ?? "").trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(code)) return `${String(n)} (unknown currency)`
  try {
    return new Intl.NumberFormat("en-BH", { style: "currency", currency: code }).format(Number(n))
  } catch {
    return `${String(n)} ${code}`
  }
}
