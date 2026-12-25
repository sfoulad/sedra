/**
 * A business reference (handle or id) as sent by a client: a short plain string without control characters. Anything else
 * (a NUL byte, an array, an object, a number) is refused as invalid_input before any lookup, instead of reaching the
 * database layer and failing as an internal error (MCP-SEC-12).
 */
export const isValidTenantRef = (v: unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= 128 && !/[\u0000-\u001f\u007f]/.test(v)
