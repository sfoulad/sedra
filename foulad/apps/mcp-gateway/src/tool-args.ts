/** A tenant argument is a handle or id: a short plain string without control characters (NUL, newline...). */
export const validTenantArg = (v: unknown) => typeof v === "string" && v.length >= 1 && v.length <= 128 && !/[\u0000-\u001f\u007f]/.test(v)
