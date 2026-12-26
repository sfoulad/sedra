const SECRET_KEYS = /(password|secret|token|api_?key|authorization|card|cvv|cvc|pan|iban|account_number)/i

export function maskEmail(email?: string | null) {
  if (!email) return email ?? null
  const [u, d] = String(email).split("@")
  if (!d) return "***"
  return `${u.slice(0, 1)}***@${d}`
}

export function maskPhone(phone?: string | null) {
  if (!phone) return phone ?? null
  const s = String(phone)
  return s.length <= 4 ? "***" : `${"*".repeat(s.length - 4)}${s.slice(-4)}`
}

/** Deep-copies a value, replacing secret-looking fields. Used for audit logs. */
export function redactDeep(value: any, depth = 0): any {
  if (depth > 6) return "[truncated]"
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactDeep(v, depth + 1))
  if (value && typeof value === "object") {
    const out: any = {}
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.test(k)) out[k] = "[redacted]"
      // A temporary download link to a person's file works for anyone who holds it.
      else if (k === "download_url") out[k] = "[redacted]"
      else if (k === "data_base64" && typeof v === "string") out[k] = `[file ${Math.round((v.length * 3) / 4)} bytes]`
      else if (/email/i.test(k) && typeof v === "string") out[k] = maskEmail(v)
      else if (/phone/i.test(k) && typeof v === "string") out[k] = maskPhone(v)
      else out[k] = redactDeep(v, depth + 1)
    }
    return out
  }
  if (typeof value === "string" && value.length > 2000) return value.slice(0, 2000) + "…"
  return value
}
