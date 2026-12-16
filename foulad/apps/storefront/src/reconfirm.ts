/**
 * Checkout reconfirmation (D15 criterion 8), storefront side. When Core answers 409 because the total the shopper confirmed no longer
 * holds (total_changed, stock_changed, payment_amount_changed, confirmation_required), nothing was ordered or charged. The Worker keeps
 * Core's EN/AR explanation for one redirect in a short cookie and the review step shows it in the shopper's language, with a fresh total.
 * Pure, unit-tested.
 */
export const RECONFIRM_REASONS = new Set(["total_changed", "stock_changed", "payment_amount_changed", "confirmation_required"])
const MAX = 600
const enc = (o: unknown) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(o)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const dec = (v: string) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(v.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))))

/** The cookie value from Core's error object ({ details.reason, user_message: { en, ar } }). Text only, length-limited. */
export function reconfirmCookie(error: any): string {
  const m = error?.user_message ?? {}
  return enc({ e: String(m.en ?? "").slice(0, MAX), a: String(m.ar ?? "").slice(0, MAX) })
}

/** The sentence to show in the shopper's language, or null when the cookie is absent or unreadable. */
export function reconfirmNotice(cookie: string | undefined | null, locale: string): string | null {
  if (!cookie) return null
  try {
    const o = dec(cookie)
    const text = String(locale === "ar" ? o.a : o.e).slice(0, MAX)
    return text || null
  } catch { return null }
}
