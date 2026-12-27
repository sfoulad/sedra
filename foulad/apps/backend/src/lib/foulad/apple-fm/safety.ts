/**
 * Content safety for AI-produced website drafts (docs/contracts/apple-fm.md). Website configuration is data only:
 * no HTML, CSS, JavaScript, templates or executable URLs. This scan runs on the raw patch before anything else, so
 * a model can never smuggle markup through a text field. Leaf module: no imports from the website engine.
 */
export type DraftIssue = { pointer: string; message: string; code: string }

/**
 * Upper bounds on the raw patch (a guided-generation result is small; anything bigger is refused). Checked BEFORE any
 * regular expression runs, so the scan's cost is bounded (security review B1: no CPU denial of service).
 */
export const MAX_PATCH_BYTES = 64_000
/** No website text field accepts more than 5000 characters (website.ts), so longer strings are refused unscanned. */
export const MAX_STRING_CHARS = 5000
const MAX_DEPTH = 12

/**
 * Every rule is linear in the string length: no nested or adjacent unbounded quantifiers that can backtrack.
 * Bidi controls and invisible characters (U+202A-U+202E, U+2066-U+2069, U+200B-U+200D, U+2060, U+FEFF) are refused;
 * the Arabic and directional marks U+200E, U+200F and U+061C stay allowed.
 */
const RULES: Array<{ re: RegExp; code: string; message: string }> = [
  { re: /<[\/!?]?[a-z]|<!--/i, code: "unsafe_markup", message: "HTML markup is not allowed; write plain text" },
  { re: /\b(?:javascript|vbscript|livescript)\s{0,10}:/i, code: "unsafe_url", message: "Script URLs are not allowed" },
  { re: /\bdata\s{0,10}:\s{0,10}[a-z]{1,40}\/[a-z0-9.+-]/i, code: "unsafe_url", message: "data: URLs are not allowed; use the media library" },
  { re: /\bon[a-z]{3,20}\s{0,10}=/i, code: "unsafe_markup", message: "Event handler attributes are not allowed" },
  { re: /\bexpression\s{0,10}\(|\burl\s{0,10}\(|@import\b|\bbehavior\s{0,10}:|-moz-binding/i, code: "unsafe_css", message: "CSS is not allowed; use the section style options" },
  { re: /\{\{|\{%|\$\{|<%/, code: "unsafe_template", message: "Template syntax is not allowed" },
  // C0 control characters other than tab and newline (invisible content, terminal and parser tricks).
  { re: /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/, code: "unsafe_character", message: "Control characters are not allowed" },
  { re: /[\u202A-\u202E\u2066-\u2069\u200B-\u200D\u2060\uFEFF]/, code: "unsafe_character", message: "Bidirectional overrides and invisible characters are not allowed" },
]

/** Keys that never belong in a website configuration (code injection or prototype pollution). */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "html", "css", "js", "javascript", "script", "scripts", "custom_code", "custom_html", "custom_css", "raw_html", "head", "iframe", "embed"])

const ptr = (path: Array<string | number>) => "/" + path.map((p) => String(p).replace(/~/g, "~0").replace(/\//g, "~1")).join("/")

/**
 * Joiners that are ordinary writing: a zero width joiner inside an emoji sequence, and ZWJ or ZWNJ between Arabic-script
 * letters. Removed before the rules run; the stored text is never changed.
 */
const JOINERS = /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D(?=\p{Extended_Pictographic})|(?<=\p{Script=Arabic})[\u200C\u200D](?=\p{Script=Arabic})/gu

/**
 * The business-profile tokens the storefront resolves ({{trading_name}} ...): a CLOSED list, the only {{ }} a person may type.
 * Any other template syntax ({{unknown}}, {{ constructor }}) stays refused, and so does every token written by an AI client.
 */
export const PROFILE_TOKENS = ["trading_name", "legal_name", "legal_entity_type", "cr_number", "cr_branch", "registered_address", "contact_email", "contact_phone", "contact_whatsapp", "contact_address", "opening_hours"]
const PROFILE_TOKEN = new RegExp(`\\{\\{\\s*(?:${PROFILE_TOKENS.join("|")})\\s*\\}\\}`, "g")

/**
 * Every unsafe string or key in `value`, with JSON-pointer paths. Never throws. `maxBytes` bounds a raw patch; a whole
 * configuration (already bounded by its schema) is scanned without it. `profileTokens` allows the closed PROFILE_TOKENS
 * list (people writing website text); it is off by default, so product text and AI clients never get it.
 */
export function scanUnsafe(value: unknown, { maxBytes = MAX_PATCH_BYTES, profileTokens = false }: { maxBytes?: number; profileTokens?: boolean } = {}): DraftIssue[] {
  const out: DraftIssue[] = []
  let size = 0
  try { size = JSON.stringify(value ?? null).length } catch { return [{ pointer: "", code: "invalid_json", message: "The patch is not plain JSON" }] }
  if (size > maxBytes) return [{ pointer: "", code: "too_large", message: `The patch is larger than ${maxBytes} bytes` }]
  const walk = (v: unknown, path: Array<string | number>) => {
    if (out.length >= 50) return
    if (path.length > MAX_DEPTH) { out.push({ pointer: ptr(path), code: "too_deep", message: "The patch is nested too deeply" }); return }
    if (typeof v === "string") {
      if (v.length > MAX_STRING_CHARS) { out.push({ pointer: ptr(path), code: "too_long", message: `Texts are at most ${MAX_STRING_CHARS} characters` }); return }
      const text = profileTokens ? v.replace(JOINERS, "").replace(PROFILE_TOKEN, "") : v.replace(JOINERS, "")
      const r = RULES.find((x) => x.re.test(text))
      if (r) out.push({ pointer: ptr(path), code: r.code, message: r.message })
      return
    }
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, [...path, i])); return }
    if (v && typeof v === "object") {
      for (const k of Object.keys(v)) {
        if (FORBIDDEN_KEYS.has(k.toLowerCase())) { out.push({ pointer: ptr([...path, k]), code: "forbidden_key", message: `"${k}" is not allowed in a website configuration` }); continue }
        walk((v as any)[k], [...path, k])
      }
    }
  }
  walk(value, [])
  return out
}

export const toPointer = ptr
