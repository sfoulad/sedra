import crypto from "crypto"
import dns from "dns/promises"
import net from "net"
import type SharpModule from "sharp"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { WEBSITE_MODULE } from "../../modules/website"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { storeObject } from "./profile"
import { entitlementsOf } from "./business-modules"
import { defaultMediaAllowanceMb } from "./entitlement-catalog"
import { TenantScope } from "./scope"
import { writeSiteJson } from "./website"

/**
 * Media library for storefront images (logos, banners, product photos, AI-generated art).
 * - Content-addressed per business (sha256 of the original): uploading the same file twice stores it once.
 * - Optimised on the way in: orientation fixed, metadata stripped, longest side at most 2400 px, plus WebP
 *   variants 480/960/1600 px wide (<base>-w<width>.webp) for responsive srcset.
 * - Counted against the business's allowance: 500 MB, or the plan's limits.media_storage_mb when a plan sets it
 *   (not listed in the public entitlement catalog, so existing app decoders are unaffected).
 * - Website configuration stores only URLs; binaries never travel through MCP responses or JSON configs.
 * Private documents (payment receipts) are never stored here.
 */
type C = any
export const VARIANT_WIDTHS = [480, 960, 1600] as const
export const MAX_INPUT_BYTES = 15 * 1024 * 1024
const MAX_SIDE = 2400
const svc = (c: C) => c.resolve(WEBSITE_MODULE)

export async function allowanceBytes(c: C, tenantId: string) {
  const ent = await entitlementsOf(c, tenantId)
  const mb = (ent.limits as any)?.media_storage_mb
  return mb === null ? null : (typeof mb === "number" ? mb : defaultMediaAllowanceMb()) * 1024 * 1024
}

export async function mediaUsage(c: C, tenantId: string) {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select count(*)::int as assets, coalesce(sum(total_bytes), 0)::bigint as used from foulad_media_asset where tenant_id = ? and deleted_at is null`, [tenantId])
  const allowance = await allowanceBytes(c, tenantId)
  const used = Number(rows[0]?.used ?? 0)
  return { assets: Number(rows[0]?.assets ?? 0), used_bytes: used, allowance_bytes: allowance, used_percent: allowance ? Math.round((used / allowance) * 1000) / 10 : null }
}

export function assetView(a: any) {
  return {
    id: a.id, url: a.url, content_type: a.content_type, width: a.width, height: a.height, bytes: a.bytes, total_bytes: a.total_bytes,
    variants: a.variants ?? [], srcset: (a.variants ?? []).map((v: any) => `${v.url} ${v.width}w`).join(", ") || null,
    alt: a.alt ?? null, title: a.title ?? null, tags: a.tags ?? [], source: a.source, source_url: a.source_url ?? null, created_at: a.created_at,
  }
}

/**
 * sharp (libvips) is loaded on first use, not at boot: most processes never handle an image upload, and the
 * native library is sizeable. Its operation cache is switched off so decoded images are not kept in memory
 * between uploads.
 */
let sharpModule: typeof SharpModule | null = null
function loadSharp(): typeof SharpModule {
  if (!sharpModule) {
    const m = require("sharp") as typeof SharpModule
    m.cache(false)
    sharpModule = m
  }
  return sharpModule
}

export async function optimise(buf: Buffer) {
  const sharp = loadSharp()
  let img = sharp(buf, { failOn: "error", limitInputPixels: 50_000_000 })
  let meta
  try { meta = await img.metadata() } catch { throw new FouladError("invalid_input", "This file is not a supported image", { reason: "unsupported_type" }) }
  if (!["png", "jpeg", "webp", "avif", "gif", "tiff"].includes(String(meta.format))) throw new FouladError("invalid_input", "Use a PNG, JPEG, WebP or AVIF image (convert HEIC to JPEG first)", { reason: "unsupported_type" })
  img = sharp(buf, { limitInputPixels: 50_000_000 }).rotate()
  const resized = img.clone().resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
  const alpha = !!meta.hasAlpha
  const original = alpha
    ? { body: await resized.clone().png({ compressionLevel: 9, palette: true }).toBuffer(), ext: "png", type: "image/png" }
    : { body: await resized.clone().jpeg({ quality: 84, mozjpeg: true }).toBuffer(), ext: "jpg", type: "image/jpeg" }
  const om = await sharp(original.body).metadata()
  const variants: { width: number; body: Buffer }[] = []
  for (const w of VARIANT_WIDTHS) variants.push({ width: w, body: await img.clone().resize({ width: w, withoutEnlargement: true }).webp({ quality: 78 }).toBuffer() })
  return { original, width: om.width ?? null, height: om.height ?? null, variants }
}

/** Stores an image in the business's library (deduplicated, optimised, within the allowance). */
export async function ingestImage(c: C, actor: any, tenantId: string, buf: Buffer, o: { source?: "upload" | "import" | "ai"; source_url?: string | null; alt?: { en?: string; ar?: string } | null; title?: string | null; tags?: string[] } = {}) {
  if (!buf.length) throw new FouladError("invalid_input", "Empty file")
  if (buf.length > MAX_INPUT_BYTES) throw new FouladError("invalid_input", "The image is larger than 15 MB", { reason: "too_large", max_bytes: MAX_INPUT_BYTES })
  const sha = crypto.createHash("sha256").update(buf).digest("hex")
  const [existing] = await svc(c).listMediaAssets({ tenant_id: tenantId, sha256: sha }, { take: 1 })
  if (existing) {
    if (o.alt && !existing.alt) await svc(c).updateMediaAssets({ id: existing.id, alt: o.alt })
    return { asset: assetView({ ...existing, alt: existing.alt ?? o.alt ?? null }), deduplicated: true }
  }
  const p = await optimise(buf)
  const total = p.original.body.length + p.variants.reduce((s, v) => s + v.body.length, 0)
  const allowance = await allowanceBytes(c, tenantId)
  if (allowance !== null) {
    const used = (await mediaUsage(c, tenantId)).used_bytes
    if (used + total > allowance) throw new FouladError("conflict", "The media storage allowance is full. Remove unused images (media.unused) or upgrade the plan.", { reason: "storage_full", used_bytes: used, allowance_bytes: allowance, needed_bytes: total })
  }
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const base = `media/${String(t.handle).toLowerCase()}/uploads/${sha.slice(0, 40)}`
  const url = await storeObject(c, `${base}-o.${p.original.ext}`, p.original.body, p.original.type)
  const variants: { width: number; format: string; bytes: number; url: string }[] = []
  for (const v of p.variants) variants.push({ width: v.width, format: "webp", bytes: v.body.length, url: await storeObject(c, `${base}-w${v.width}.webp`, v.body, "image/webp") })
  const row = await svc(c).createMediaAssets({
    tenant_id: tenantId, sha256: sha, url, content_type: p.original.type, width: p.width, height: p.height, bytes: p.original.body.length, total_bytes: total,
    variants, alt: o.alt ?? null, title: o.title ?? null, tags: o.tags ?? [], source: o.source ?? "upload", source_url: o.source_url ?? null, uploaded_by: actor ? `${actor.type}:${actor.id}` : null,
  })
  return { asset: assetView(row), deduplicated: false, optimised: { input_bytes: buf.length, stored_bytes: total } }
}

/* ---------------------------------------------------------------- import from an https URL (SSRF-safe) */

function privateIp(ip: string) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number)
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
  }
  const x = ip.toLowerCase()
  return x === "::1" || x === "::" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe80") || x.startsWith("::ffff:") && privateIp(x.slice(7))
}

export async function fetchExternalImage(rawUrl: string) {
  let url = new URL(rawUrl)
  for (let hop = 0; hop < 4; hop++) {
    if (url.protocol !== "https:") throw new FouladError("invalid_input", "Only https links can be imported", { reason: "https_only" })
    if (url.username || url.password || (url.port && url.port !== "443")) throw new FouladError("invalid_input", "This link cannot be imported", { reason: "url_not_allowed" })
    const addrs: { address: string }[] = await dns.lookup(url.hostname, { all: true }).catch(() => [])
    if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new FouladError("invalid_input", "This link cannot be imported", { reason: "url_not_allowed" })
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000), headers: { "user-agent": "SedraMediaImport/1.0", accept: "image/*" } })
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { url = new URL(r.headers.get("location")!, url); continue }
    if (!r.ok || !r.body) throw new FouladError("conflict", `The image could not be downloaded (HTTP ${r.status})`, { reason: "download_failed" })
    if (Number(r.headers.get("content-length") ?? 0) > MAX_INPUT_BYTES) throw new FouladError("invalid_input", "The image is larger than 15 MB", { reason: "too_large" })
    const chunks: Buffer[] = []
    let n = 0
    for await (const ch of r.body as any) {
      n += ch.length
      if (n > MAX_INPUT_BYTES) throw new FouladError("invalid_input", "The image is larger than 15 MB", { reason: "too_large" })
      chunks.push(Buffer.from(ch))
    }
    return { body: Buffer.concat(chunks), final_url: url.toString() }
  }
  throw new FouladError("invalid_input", "Too many redirects", { reason: "too_many_redirects" })
}

/* ---------------------------------------------------------------- short-lived upload URLs */

const signKey = () => crypto.createHmac("sha256", process.env.APP_JWT_SECRET || process.env.JWT_SECRET || "dev-only-jwt_secret").update("sedra-media-upload").digest()
export function createUploadToken(tenantId: string, actor: any, ttlMs = 15 * 60_000) {
  const payload = Buffer.from(JSON.stringify({ t: tenantId, a: `${actor.type}:${actor.id}`, e: Date.now() + ttlMs, n: crypto.randomBytes(9).toString("base64url") })).toString("base64url")
  const sig = crypto.createHmac("sha256", signKey()).update(payload).digest("base64url")
  return { token: `${payload}.${sig}`, expires_at: new Date(Date.now() + ttlMs).toISOString() }
}
/**
 * Verifies the link, then spends it ONCE in the shared store (Redis cache plus lock in production), so a second instance or a
 * restart cannot replay it (WS-08); production without the shared store refuses. The person or assistant it was issued to must
 * still be a team member (operator or above) of the business when it is used.
 */
export async function redeemUploadToken(c: C, token: string) {
  const [payload, sig] = String(token).split(".")
  if (!payload || !sig) throw new FouladError("unauthenticated", "Invalid upload link")
  const want = crypto.createHmac("sha256", signKey()).update(payload).digest()
  const got = Buffer.from(sig, "base64url")
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new FouladError("unauthenticated", "Invalid upload link")
  const p = JSON.parse(Buffer.from(payload, "base64url").toString())
  if (Date.now() > p.e) throw new FouladError("unauthenticated", "The upload link expired", { reason: "expired" })
  const [type, ...rest] = String(p.a).split(":")
  const id = rest.join(":")
  // Membership first: a revoked person's link is refused without spending it.
  const members = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: p.t, actor_type: type, actor_id: id }, { take: 1 })
  if (!members.length || !["owner", "manager", "operator"].includes(members[0].role)) throw new FouladError("forbidden", "The upload link is no longer valid for this business", { reason: "membership_revoked" })
  const { isProductionRuntime } = require("./runtime-env") as typeof import("./runtime-env")
  if (isProductionRuntime() && !String(process.env.REDIS_URL ?? "").trim()) throw new FouladError("unavailable", "Uploads are temporarily unavailable. Try again shortly.", { reason: "store_unavailable" })
  const { withLock, kvGet, kvSet, KvUnavailable } = require("./onboarding/kv") as typeof import("./onboarding/kv")
  const key = `media-upload-nonce:${p.n}`
  try {
    await withLock(c, key, async () => {
      if (await kvGet(c, key, true)) throw new FouladError("conflict", "The upload link was already used", { reason: "already_used" })
      await kvSet(c, key, 1, Math.max(60, Math.ceil((p.e - Date.now()) / 1000) + 60), true)
    })
  } catch (e) {
    if (e instanceof KvUnavailable) throw new FouladError("unavailable", "Uploads are temporarily unavailable. Try again shortly.", { reason: "store_unavailable" })
    throw e
  }
  return { tenantId: p.t as string, actor: { type, id } }
}

/* ---------------------------------------------------------------- references and cleanup */

/** Every asset URL the business uses: website draft and published config, versions kept for rollback, product images. */
export async function referencedUrls(c: C, tenantId: string) {
  const site = (await svc(c).listWebsites({ tenant_id: tenantId }, { take: 1 }))[0]
  const versions = await svc(c).listWebsiteVersions({ tenant_id: tenantId }, { take: 20, order: { version: "DESC" } })
  const text = JSON.stringify([site?.draft, site?.published, ...versions.map((v: any) => v.config)])
  let products = ""
  const pids: string[] = await TenantScope.productIds(c, tenantId)
  if (pids.length) {
    const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["thumbnail", "images.url"], filters: { id: pids } })
    products = JSON.stringify(data)
  }
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  // The business profile's logo and favicon are in use too (never offered for cleanup).
  const profile = await require("./business-profile").profileRow(c, tenantId).catch(() => null)
  return `${text}${products}${JSON.stringify(t.theme ?? {})}${JSON.stringify([profile?.logo_url ?? null, profile?.favicon_url ?? null])}`
}

export async function unusedAssets(c: C, tenantId: string) {
  const refs = await referencedUrls(c, tenantId)
  const assets = await svc(c).listMediaAssets({ tenant_id: tenantId }, { take: 2000, order: { created_at: "DESC" } })
  const base = (u: string) => u.replace(/-o\.(png|jpg|webp)$/, "")
  return assets.filter((a: any) => !refs.includes(base(a.url)))
}

export async function deleteUnusedAsset(c: C, tenantId: string, id: string) {
  const [a] = await svc(c).listMediaAssets({ id, tenant_id: tenantId }, { take: 1 })
  if (!a) throw new FouladError("not_found", "Image not found")
  if ((await referencedUrls(c, tenantId)).includes(a.url.replace(/-o\.(png|jpg|webp)$/, ""))) throw new FouladError("conflict", "This image is still used by the website or a product", { reason: "in_use" })
  const ingest = process.env.MEDIA_INGEST_URL?.replace(/\/$/, ""), tok = process.env.MEDIA_INGEST_TOKEN
  const pub = (process.env.MEDIA_PUBLIC_URL || "https://media.sedra.one").replace(/\/$/, "")
  if (ingest && tok) for (const u of [a.url, ...(a.variants ?? []).map((v: any) => v.url)]) {
    if (u.startsWith(`${pub}/`)) await fetch(`${ingest}/${u.slice(pub.length + 1)}`, { method: "DELETE", headers: { authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
  }
  await svc(c).softDeleteMediaAssets([a.id])
  return { removed: a.id, freed_bytes: a.total_bytes }
}

/** The image fields of a website configuration (the same key set the library-only check uses); gallery images carry `url`. */
const REPLACE_KEYS = new Set(["image_url", "image_mobile_url", "logo_dark", "favicon_url", "logo_url"])
/** The business profile owns these: an AI client may not change them through the website (the same rule as website.update_draft). */
const PROFILE_OWNED_IMAGE_KEYS = new Set(["logo_url", "favicon_url"])

/**
 * Replaces one image URL by another in the website DRAFT (published site unchanged until publish). Only values of image fields
 * that EQUAL `fromUrl` change (never a substring of a link, a text or a profile-owned logo/favicon for AI clients), the result
 * goes through the same validator and the one draft write path (attribution, if_revision, schedule voiding) (WS-04).
 */
export async function replaceInDraft(c: C, tenantId: string, fromUrl: string, toUrl: string, o: { ifRevision?: string | null; changedBy?: any; ai?: boolean } = {}) {
  const [site] = await svc(c).listWebsites({ tenant_id: tenantId }, { take: 1 })
  if (!site) throw new FouladError("not_found", "No website yet")
  const { draftRevision, updateDraft, validateDraft } = require("./website") as typeof import("./website")
  const rev = draftRevision(site.draft)
  if (o.ifRevision && o.ifRevision !== rev) throw new FouladError("conflict", "The website draft changed since you read it. Read it again and reapply your change.", { reason: "revision_conflict", current_revision: rev })
  const draft = JSON.parse(JSON.stringify(site.draft))
  let count = 0
  const walk = (v: any, key: string | null, parentIsImages: boolean) => {
    if (Array.isArray(v)) { v.forEach((x, i) => { if (x && typeof x === "object" && !Array.isArray(x)) walkObj(x, key === "images") ; else walk(x, key, false) }); return }
    if (v && typeof v === "object") walkObj(v, false)
  }
  const walkObj = (o2: any, inGallery: boolean) => {
    for (const k of Object.keys(o2)) {
      const v = o2[k]
      const isImageField = REPLACE_KEYS.has(k) || (inGallery && k === "url")
      if (typeof v === "string") {
        if (isImageField && v === fromUrl && !(o.ai && PROFILE_OWNED_IMAGE_KEYS.has(k))) { o2[k] = toUrl; count++ }
      } else walk(v, k, false)
    }
  }
  walkObj(draft, false)
  if (!count) return { replaced: 0 }
  const changed = Object.fromEntries(Object.keys(draft).filter((k) => JSON.stringify(draft[k]) !== JSON.stringify(site.draft?.[k])).map((k) => [k, draft[k]]))
  const v = await validateDraft(c, tenantId, { patch: changed, assisted_by: "manual" }, { compatAsWarnings: true })
  if (!v.valid) throw new FouladError("invalid_input", "The change did not pass validation", { reason: "draft_validation_failed", issues: v.issues })
  await updateDraft(c, tenantId, v.normalized_patch as any, undefined, o.ifRevision, o.changedBy)
  return { replaced: count }
}
