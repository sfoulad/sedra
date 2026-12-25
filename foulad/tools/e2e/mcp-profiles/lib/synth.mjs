/**
 * Minimal valid input from a JSON schema (the registry's `input_schema`), with overrides. Only REQUIRED properties are
 * generated unless the override names more. Strings that carry a pattern need a hint (PATTERN_HINTS or an override); an
 * unhandled one throws with its path, so nothing is ever guessed silently. The unit spec then validates every generated
 * input against the capability's own zod schema, so a synthesized input that the registry would refuse fails the build.
 */
const PATTERN_HINTS = [
  [/\(ord\|pay\|ret/, () => "ord_{{run}}:invoiced"],
  [/\[01\]\\d\|2\[0-3\]/, (key) => (/end/.test(key) ? "17:00" : "09:00")],
  [/\\d\{4\}-\\d\{2\}-\\d\{2\}\$/, () => "{{today}}"],
  [/\^\[a-z0-9\]\[a-z0-9\._-\]\*\$/, () => "acc.{{run}}"],
  [/\^\(\?:\[A-Za-z0-9_'\+\\-\]\+\\\./, () => "acceptance@example.com"],
  [/\^\(\?:\(\?:\\d\{4\}/, () => "{{today}}T10:00:00.000Z"],
]
const BY_KEY = [
  [/^(date|as_of|received_at|period_start|period_end|due_date|valid_until|from|to|refunded_at)$/, () => "{{today}}"],
  [/^(starts_on|ends_on)$/, () => "{{in30}}"],
  [/^(year)$/, () => 2026],
  [/currency_code/, () => "bhd"],
  [/^(amount|cost|price|qty|quantity|value|deposit|withdrawal)$/, () => "10.000"],
  [/(^|_)(id)$/, (k) => `acc_{{run}}_${k.replace(/_id$/, "")}`],
  [/^(email)$/, () => "acceptance@example.com"],
  [/^(name|title|name_en|account_name|bank_name|summary)$/, (k) => `Acceptance ${k} {{run}}`],
  [/^(reason|note|notes|text|body|statement|detail|description|confirmation_note)$/, (k) => `Acceptance ${k} {{run}}`],
  [/^code$/, () => "ACC{{run}}"],
  [/^sku$/, () => "{{own.sku}}"],
]

export function synth(schema, { key = "", path = "$", over = {} } = {}) {
  if (schema == null) return undefined
  if ("const" in schema) return schema.const
  if (schema.oneOf) return synth(schema.oneOf[0], { key, path, over })
  if (schema.anyOf) {
    const nn = schema.anyOf.filter((s) => s.type !== "null")
    return synth(nn[0] ?? schema.anyOf[0], { key, path, over })
  }
  if (schema.enum) return schema.enum[0]
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type
  switch (type) {
    case "object": {
      const out = {}
      const props = schema.properties ?? {}
      const names = new Set([...(schema.required ?? []), ...Object.keys(over)])
      for (const k of names) {
        if (k in over) { out[k] = over[k]; continue }
        if (!props[k]) throw new Error(`synth: ${path}.${k} is not a property of the schema`)
        out[k] = synth(props[k], { key: k, path: `${path}.${k}`, over: over[k] ?? {} })
      }
      return out
    }
    case "array": {
      const n = Math.max(1, schema.minItems ?? 1)
      return Array.from({ length: n }, () => synth(schema.items ?? {}, { key, path: `${path}[]`, over: {} }))
    }
    case "boolean": return false
    case "integer": return Math.max(1, schema.minimum ?? 1)
    case "number": return Math.max(1, schema.minimum ?? 1)
    case "string": {
      if (schema.format === "date-time") return "{{today}}T10:00:00.000Z"
      if (schema.format === "uri") return "https://example.com/acc-{{run}}.jpg"
      if (schema.format === "email") return "acceptance@example.com"
      if (schema.pattern) {
        const h = PATTERN_HINTS.find(([re]) => re.test(schema.pattern))
        if (h) return h[1](key)
        throw new Error(`synth: ${path} has a pattern (${schema.pattern.slice(0, 60)}) and no hint`)
      }
      const k = BY_KEY.find(([re]) => re.test(key))
      let v = k ? k[1](key) : `acc-{{run}}-${key || "x"}`
      if (typeof v === "string" && schema.minLength && v.length < schema.minLength) v = v.padEnd(schema.minLength, "x")
      return v
    }
    default: return {}
  }
}

/**
 * A different payload for the same idempotency key. The conflict is detected before the handler runs, so the second payload
 * only has to be valid and different: change free text (never an enumeration, pattern or format), a number or a boolean;
 * failing that, point an id at another (non-existent) id.
 */
export function deriveAlt(input, schema = {}) {
  const FREE = /(^|_)id$|^id$|date|_at$|^status$|^kind$|^type$|^owner_type$|^category$|^provider$|^direction$|^outcome$|^cadence$/
  const node = (sch, key) => (sch?.properties?.[key] ?? sch?.anyOf?.find((a) => a.properties?.[key])?.properties?.[key] ?? null)
  const pass = (o, sch, fn) => {
    for (const [k, v] of Object.entries(o)) {
      const sub = node(sch, k)
      if (v && typeof v === "object" && !Array.isArray(v)) { if (pass(v, sub, fn)) return true; continue }
      if (Array.isArray(v)) { const it = sub?.items; for (const x of v) if (x && typeof x === "object" && pass(x, it, fn)) return true; continue }
      const n = fn(v, k, sub)
      if (n !== undefined) { o[k] = n; return true }
    }
    return false
  }
  const clone = JSON.parse(JSON.stringify(input))
  const plain = (s) => s && !s.enum && !s.pattern && !s.format && s.const === undefined && !(s.anyOf && s.anyOf.some((a) => a.enum || a.pattern))
  if (pass(clone, schema, (v, k, s) => (typeof v === "string" && plain(s) && !FREE.test(k) && /[A-Za-z]/.test(v) && !v.startsWith("{{") && !(s.maxLength && v.length + 6 > s.maxLength) ? v + " (alt)" : typeof v === "number" && s && s.maximum === undefined && !s.enum ? v + 1 : typeof v === "boolean" ? !v : undefined))) return clone
  // an optional free-text property the call does not set yet
  const c2 = JSON.parse(JSON.stringify(input))
  for (const k of ["note", "reason", "notes", "text", "title", "description", "summary", "name"]) {
    const s = schema?.properties?.[k]
    if (s && s.type === "string" && plain(s) && !(k in c2)) { c2[k] = "Acceptance alt {{run}}"; return c2 }
  }
  // another copy of the same fixture entity (the conflict is raised before the handler, so any valid payload will do)
  const c3 = JSON.parse(JSON.stringify(input))
  const swap = (o) => { for (const [k, v] of Object.entries(o)) { if (v && typeof v === "object") { if (swap(v)) return true } else if (typeof v === "string" && /^\{\{own\.[a-z_0-9]+\}\}$/.test(v)) { o[k] = v.replace("}}", "#dr}}"); return true } } return false }
  return swap(c3) ? c3 : null
}
