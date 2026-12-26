import { FouladError } from "./errors"

/**
 * Server-side image validation shared by every way an image can enter a business's media library: the app route,
 * the single-use upload link (ChatGPT, Claude, other assistants), media.import_url and direct API clients. One
 * function, one policy, so no client can get a weaker check.
 *
 * Policy (docs/media-artwork.md):
 * - The file CONTENT decides the type (magic bytes), never the file name or a client header. A declared type that
 *   disagrees with the content is refused (type_mismatch).
 * - Allowed: PNG, JPEG, WebP, AVIF. GIF, TIFF, HEIC, PDF and everything else are refused.
 * - SVG is refused outright (svg_not_allowed). A sanitiser for an XML dialect with scripts, foreignObject, external
 *   references and entity expansion is a standing attack surface, and a business only needs raster artwork; the
 *   media Worker has no SVG key for merchants either. Nothing to sanitise, nothing to bypass.
 * - Bytes that carry markup of active content (script, svg, html, iframe, ...) inside an image are refused
 *   (active_content_detected) as well as neutralised: stored files are always re-encoded from decoded pixels, so no
 *   input byte is ever served.
 * - Size and dimension limits are checked from the header before any decoder runs (decompression-bomb guard).
 */
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024
export const MAX_IMAGE_SIDE = 12_000
export const MAX_IMAGE_PIXELS = 50_000_000
export const MAX_ALT_CHARS = 200

export type ImageKind = "png" | "jpeg" | "webp" | "avif"
export const IMAGE_MIME: Record<ImageKind, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", avif: "image/avif" }
export const ALLOWED_IMAGE_TYPES = Object.values(IMAGE_MIME)

const bad = (message: string, reason: string, extra: Record<string, unknown> = {}) => new FouladError("invalid_input", message, { reason, ...extra })

/** Content-based type: the first bytes only. Returns null for anything that is not one of the four raster types. */
export function sniffImageKind(b: Buffer): ImageKind | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png"
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg"
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "webp"
  if (b.length >= 16 && b.toString("latin1", 4, 8) === "ftyp") {
    const brands = [b.toString("latin1", 8, 12)]
    const size = Math.min(b.readUInt32BE(0), 64, b.length)
    for (let i = 16; i + 4 <= size; i += 4) brands.push(b.toString("latin1", i, i + 4))
    if (brands.includes("avif")) return "avif"
  }
  return null
}

/** True when the head of the file reads as SVG/XML text (any encoding BOM, leading whitespace or comments allowed). */
export function looksLikeSvg(b: Buffer): boolean {
  let head = b.subarray(0, 4096)
  let text: string
  if (head[0] === 0xff && head[1] === 0xfe) text = head.toString("utf16le")
  else if (head[0] === 0xfe && head[1] === 0xff) text = Buffer.from(head).swap16().toString("utf16le")
  else text = head.toString("utf8")
  text = text.replace(/^\uFEFF/, "").toLowerCase()
  return /<svg[\s>/]/.test(text) || /^\s*(<\?xml|<!doctype\s+svg|<!--[\s\S]*?-->\s*<svg)/.test(text)
}

const ACTIVE = /<\s*script|<\s*svg[\s>/]|<\s*html|<\s*iframe|<\s*object|<\s*embed|<\s*foreignobject|<!doctype|<!entity|javascript:|vbscript:|\bon(?:load|error|click|mouseover)\s*=/i
/** Markup of active content anywhere in the bytes (EXIF, comments, trailing data). Real images do not contain it. */
export const hasActiveContent = (b: Buffer) => ACTIVE.test(b.toString("latin1"))

function pngSize(b: Buffer) {
  if (b.length < 33 || b.toString("latin1", 12, 16) !== "IHDR") return null
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}
function jpegSize(b: Buffer) {
  let i = 2
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue }
    const m = b[i + 1]
    if (m === 0xff) { i++; continue }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue }
    if (m === 0xd9 || m === 0xda) return null
    const len = b.readUInt16BE(i + 2)
    if (len < 2) return null
    if ((m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) }
    i += 2 + len
  }
  return null
}
function webpSize(b: Buffer) {
  if (b.length < 30) return null
  const riff = b.readUInt32LE(4)
  if (riff + 8 > b.length) return null // truncated
  const t = b.toString("latin1", 12, 16)
  if (t === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) }
  if (t === "VP8L") { if (b[20] !== 0x2f) return null; const v = b.readUInt32LE(21); return { width: 1 + (v & 0x3fff), height: 1 + ((v >> 14) & 0x3fff) } }
  if (t === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
  return null
}
function avifSize(b: Buffer) {
  const i = b.indexOf("ispe", 0, "latin1")
  if (i < 0 || i + 16 > b.length) return null
  return { width: b.readUInt32BE(i + 8), height: b.readUInt32BE(i + 12) }
}
export function readImageSize(b: Buffer, kind: ImageKind): { width: number; height: number } | null {
  try { return kind === "png" ? pngSize(b) : kind === "jpeg" ? jpegSize(b) : kind === "webp" ? webpSize(b) : avifSize(b) } catch { return null }
}

/** A PNG must end with its IEND chunk and nothing after it: appended HTML, script or archive data is refused. */
function pngTrailing(b: Buffer) {
  const end = b.lastIndexOf(Buffer.from("IEND"))
  return end < 4 ? -1 : b.length - (end + 8)
}

export type CheckedImage = { kind: ImageKind; mime: string; width: number; height: number }

/**
 * Validates raw bytes before any decoder sees them. `declaredType` is the client's claim (Content-Type header, form
 * field, import response header): image/* must equal the detected type; octet-stream (or nothing) is accepted;
 * anything else (text/html, image/svg+xml, ...) is refused.
 */
export function assertImage(b: Buffer, declaredType?: string | null, maxBytes = MAX_IMAGE_BYTES): CheckedImage {
  if (!b.length) throw bad("Empty file", "empty_file")
  if (b.length > maxBytes) throw bad(`The image is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`, "too_large", { max_bytes: maxBytes })
  const kind = sniffImageKind(b)
  if (!kind) {
    if (looksLikeSvg(b)) throw bad("SVG images are not accepted. Use a PNG, JPEG, WebP or AVIF image", "svg_not_allowed", { allowed: ALLOWED_IMAGE_TYPES })
    throw bad("Use a PNG, JPEG, WebP or AVIF image (convert HEIC or GIF to JPEG or PNG first)", "unsupported_type", { allowed: ALLOWED_IMAGE_TYPES })
  }
  const declared = (declaredType ?? "").split(";")[0].trim().toLowerCase()
  if (declared && declared !== "application/octet-stream" && declared !== "binary/octet-stream" && declared !== IMAGE_MIME[kind] && !(kind === "jpeg" && declared === "image/jpg"))
    throw bad("The image content does not match its declared type", "type_mismatch", { declared, detected: IMAGE_MIME[kind] })
  if (hasActiveContent(b)) throw bad("This file contains embedded active content and was refused", "active_content_detected")
  if (kind === "png" && pngTrailing(b) !== 0) throw bad("The image is damaged or has extra data after its end", "corrupt_image")
  const size = readImageSize(b, kind)
  if (!size) throw bad("The image is damaged or incomplete", "corrupt_image")
  if (size.width < 1 || size.height < 1) throw bad("The image is damaged or incomplete", "corrupt_image")
  if (size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE || size.width * size.height > MAX_IMAGE_PIXELS)
    throw bad("The image dimensions are too large", "dimensions_too_large", { max_side: MAX_IMAGE_SIDE, max_pixels: MAX_IMAGE_PIXELS })
  return { kind, mime: IMAGE_MIME[kind], ...size }
}

/* ------------------------------------------------------------------ alternative text */

/**
 * Alternative text for an image placed on the website: English AND Arabic, 1 to 200 characters each, plain text only
 * (no markup, template tokens or control characters). Used when an image is assigned to website content.
 */
export function plainAlt(v: unknown, field: string): string {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : ""
  if (!s) throw bad(`Alternative text (${field}) is required`, "alt_required", { field })
  if (s.length > MAX_ALT_CHARS) throw bad(`Alternative text (${field}) is longer than ${MAX_ALT_CHARS} characters`, "alt_too_long", { field, max: MAX_ALT_CHARS })
  if (/[<>]|&(#|[a-z]+;)|\{\{|\}\}|\$\{|javascript:|data:|[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/i.test(s)) throw bad(`Alternative text (${field}) must be plain text without markup`, "alt_not_plain_text", { field })
  return s
}
export const requireAlt = (alt: { en?: unknown; ar?: unknown } | null | undefined) => ({ en: plainAlt(alt?.en, "en"), ar: plainAlt(alt?.ar, "ar") })
/** Optional alt (library edits): each language that is present must be plain text; missing ones stay missing. */
export const optionalAlt = (alt: { en?: string; ar?: string } | null | undefined) => {
  const out: { en?: string; ar?: string } = {}
  if (alt?.en !== undefined && alt.en !== "") out.en = plainAlt(alt.en, "en")
  if (alt?.ar !== undefined && alt.ar !== "") out.ar = plainAlt(alt.ar, "ar")
  return out
}
