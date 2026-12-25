import crypto from "crypto"
import { ROOT_URL, addressUrl } from "./website-address"

/**
 * The page the Website Studio preview shows: exactly the HTML the public storefront renders, read by Core from the
 * business's own sedra.one address. There is no second renderer. The draft is read with a render token that:
 * - is stateless (HMAC over business and expiry, key derived from the server secret under its own label), so it never
 *   replaces the preview link a person has shared;
 * - lives two minutes, opens only the draft preview of that one business, and never leaves Core.
 */
export const RENDER_TOKEN_PREFIX = "rp_"
export const RENDER_TOKEN_TTL_S = 120
export const PREVIEW_PATH = /^\/(pages\/[a-z0-9-]{1,80})?$/
export const PREVIEW_MAX_BYTES = 200_000
const LABEL = "sedra:website-preview-render:v1"
const SHAPE = /^rp_([0-9a-z]{1,10})-([A-Za-z0-9_-]{43})$/

const mac = (secret: string, tenantId: string, exp: number) =>
  crypto.createHmac("sha256", crypto.createHmac("sha256", secret).update(LABEL).digest()).update(`${tenantId}|${exp}`).digest("base64url")

export function issueRenderToken(secret: string, tenantId: string, nowMs: number = Date.now()): string {
  if (!secret || secret.length < 16) throw new Error("A server secret is required to sign a preview")
  const exp = Math.floor(nowMs / 1000) + RENDER_TOKEN_TTL_S
  return `${RENDER_TOKEN_PREFIX}${exp.toString(36)}-${mac(secret, tenantId, exp)}`
}

export function verifyRenderToken(secret: string | undefined, tenantId: string, token: string, nowMs: number = Date.now()): boolean {
  const m = SHAPE.exec(token)
  if (!secret || !m) return false
  const exp = parseInt(m[1], 36)
  if (exp * 1000 <= nowMs || exp * 1000 > nowMs + (RENDER_TOKEN_TTL_S + 30) * 1000) return false
  return crypto.timingSafeEqual(Buffer.from(mac(secret, tenantId, exp)), Buffer.from(m[2]))
}

/** Scripts and resource hints are dropped, and root-relative addresses made absolute. Nothing visible is changed. */
export function preparePage(html: string, token?: string): string {
  let out = html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<link\b[^>]*\brel="(?:preload|preconnect|dns-prefetch)"[^>]*>/gi, "")
    .replace(/(\s(?:src|href)=")\/(?!\/)/g, `$1${ROOT_URL}/`)
    .replace(/(\ssrcset=")([^"]*)"/g, (_m, a, v) => `${a}${v.replace(/(^|,\s*)\/(?!\/)/g, `$1${ROOT_URL}/`)}"`)
  if (token) out = out.split(token).join("")
  return out
}

export type RenderedPage = { status: "ok"; html: string } | { status: "unavailable"; reason: "no_address" | "never_published" | "not_served" | "too_large"; html: null }
const no = (reason: "no_address" | "never_published" | "not_served" | "too_large"): RenderedPage => ({ status: "unavailable", reason, html: null })

export async function renderPage(o: { address: string | null; published: boolean; secret: string | undefined; tenantId: string; source: "draft" | "published"; path: string; locale: "en" | "ar"; fetcher?: typeof fetch }): Promise<RenderedPage> {
  if (!o.address) return no("no_address")
  if (o.source === "published" && !o.published) return no("never_published")
  if (!PREVIEW_PATH.test(o.path)) return no("not_served")
  const url = new URL(addressUrl(o.address) + (o.path === "/" ? "" : o.path))
  url.searchParams.set("lang", o.locale)
  const token = o.source === "draft" ? issueRenderToken(o.secret ?? "", o.tenantId) : undefined
  if (token) url.searchParams.set("preview", token)
  // The URL is built from the platform's own host and the business's address; redirects are not followed.
  const res = await (o.fetcher ?? fetch)(url.toString(), { redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { "user-agent": "sedra-website-preview/1", accept: "text/html" } }).catch(() => null)
  if (!res || res.status !== 200 || !(res.headers.get("content-type") ?? "").includes("text/html")) return no("not_served")
  const html = preparePage(await res.text(), token)
  return Buffer.byteLength(html) > PREVIEW_MAX_BYTES ? no("too_large") : { status: "ok", html }
}
