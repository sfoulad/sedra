/**
 * Which sign-in methods to show a shopper (pure, unit-tested), from Core's GET /sedra/customer/auth/providers.
 * Core is the authority: a method is shown only when its boolean is true (Core sets it only when the method works
 * for real shoppers, or for test-only methods in local development) and, when Core sends `methods.<m>`, that detail
 * does not say the method is off. Anything missing or malformed, or a failed request, shows nothing: never assume a
 * method works.
 */
export type Offered = { email: boolean; apple: boolean; google: boolean; phone: boolean }
export const NONE: Offered = { email: false, apple: false, google: false, phone: false }

export function offeredMethods(p: unknown): Offered {
  if (!p || typeof p !== "object") return { ...NONE }
  const r = p as Record<string, any>
  const one = (m: keyof Offered) => {
    if (r[m] !== true) return false
    const d = r.methods?.[m]
    return !(d && typeof d === "object" && (d.available === false || d.status === "off"))
  }
  return { email: one("email"), apple: one("apple"), google: one("google"), phone: one("phone") }
}

/**
 * Customer authentication v2 (D15): Core announces it on the providers answer (`customer_auth_v2: true`, release flag
 * SEDRA_CUSTOMER_AUTH_V2). With it on there is no email code and no password sign-in for customers (guest checkout is prohibited, owner 2026-12-04):
 * the storefront hides those entries (Core refuses the routes regardless). Anything but a literal `true`, or a failed
 * request, means "not announced": the storefront then shows what it showed before.
 */
export function customerAuthV2(p: unknown): boolean {
  return !!p && typeof p === "object" && (p as Record<string, unknown>).customer_auth_v2 === true
}
