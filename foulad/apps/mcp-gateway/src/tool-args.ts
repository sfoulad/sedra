import { GATEWAY_ERRORS } from "./tool-output.ts"

/** A tenant argument is a handle or id: a short plain string without control characters (NUL, newline...). */
export const validTenantArg = (v: unknown) => typeof v === "string" && v.length >= 1 && v.length <= 128 && !/[\u0000-\u001f\u007f]/.test(v)


/**
 * What runs before any tool is dispatched (index.ts tools/call), in this order: the gateway rate limit, then the tenant
 * argument check. Both refuse here, before select_business, search, fetch or any other tool reaches Core. Returns the
 * refusal envelope, or null to carry on. The session binding (credential) check has already happened in auth().
 */
export function preflight(rateLimitOk: boolean, args: Record<string, any>) {
  if (!rateLimitOk) return GATEWAY_ERRORS.rate_limited()
  if (args?.tenant != null && !validTenantArg(args.tenant)) return GATEWAY_ERRORS.invalid_input("tenant must be a business handle or id (a short plain string)")
  return null
}
