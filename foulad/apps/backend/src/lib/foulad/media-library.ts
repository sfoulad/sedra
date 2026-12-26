import crypto from "crypto"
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
import { assertImage, MAX_IMAGE_BYTES, type ImageKind } from "./image-validation"
import { fetchPublicHttps } from "./ssrf-guard"
import { cleanTags, stagingView, reservedTags, cropToString, withSelected, RESERVED, type Crop } from "./media-staging"
import { readStoredImage, storeImage } from "./media-store"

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
export const MAX_INPUT_BYTES = MAX_IMAGE_BYTES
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
    alt: a.alt ?? null, title: a.title ?? null, tags: (a.tags ?? []).filter((t: string) => !String(t).startsWith("sedra:")), source: a.source, source_url: a.source_url ?? null, created_at: a.created_at,
    staging: stagingView(a),
    responsive: responsiveImage(a),
  }
}

/** Widths served for every library image; the storefront builds <base>-w<width>.webp from <base>-o.<ext> (image-sizes.ts). */
export function responsiveImage(a: any, sizes = "(max-width: 760px) 100vw, 1120px") {
  const v = (a?.variants ?? []) as Array<{ width: number; url: string }>
  return { widths: v.map((x) => x.width), srcset: v.map((x) => `${x.url} ${x.width}w`).join(", ") || null, sizes, width: a?.width ?? null, height: a?.height ?? null }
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

export async function optimise(buf: Buffer, kind?: ImageKind) {
  const sharp = loadSharp()
  try {
    let meta
    try { meta = await sharp(buf, { failOn: "error", limitInputPixels: 50_000_000 }).metadata() } catch { throw new FouladError("invalid_input", "This file is not a supported image", { reason: "unsupported_type" }) }
    const expected = kind === "avif" ? "heif" : kind
    if (expected && meta.format !== expected) throw new FouladError("invalid_input", "The image content does not match its type", { reason: "type_mismatch" })
    const img = sharp(buf, { limitInputPixels: 50_000_000 }).rotate()
    const resized = img.clone().resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
    const alpha = !!meta.hasAlpha
    // No withMetadata(): EXIF (GPS, camera, owner), XMP and ICC profiles are not copied to any stored file.
    const original = alpha
      ? { body: await resized.clone().png({ compressionLevel: 9, palette: true }).toBuffer(), ext: "png", type: "image/png" }
      : { body: await resized.clone().jpeg({ quality: 84, mozjpeg: true }).toBuffer(), ext: "jpg", type: "image/jpeg" }
    const om = await sharp(original.body).metadata()
    const variants: { width: number; body: Buffer }[] = []
    for (const w of VARIANT_WIDTHS) variants.push({ width: w, body: await img.clone().resize({ width: w, withoutEnlargement: true }).webp({ quality: 78 }).toBuffer() })
    return { original, width: om.width ?? null, height: om.height ?? null, variants }
  } catch (e) {
    if (e instanceof FouladError) throw e
    throw new FouladError("invalid_input", "The image is damaged or incomplete", { reason: "corrupt_image" })
  }
}

/** Stores an image in the business's library (deduplicated, optimised, within the allowance). */
export type IngestOptions = {
  source?: "upload" | "import" | "ai"; source_url?: string | null; alt?: { en?: string; ar?: string } | null; title?: string | null; tags?: string[]
  /** The client's claim about the type (Content-Type header); it must agree with the bytes. */
  declaredType?: string | null
  /** Candidate artwork details recorded with the image (stored as reserved tags, never user-editable). */
  staging?: { purpose?: string | null; crop?: string | null } | null
}
export async function ingestImage(c: C, actor: any, tenantId: string, buf: Buffer, o: IngestOptions = {}) {
  // One validation for every entry point: magic bytes, declared type, size, dimensions, SVG and active content.
  const checked = assertImage(buf, o.declaredType)
  const sha = crypto.createHash("sha256").update(buf).digest("hex")
  const [existing] = await svc(c).listMediaAssets({ tenant_id: tenantId, sha256: sha }, { take: 1 })
  if (existing) {
    if (o.alt && !existing.alt) await svc(c).updateMediaAssets({ id: existing.id, alt: o.alt })
    return { asset: assetView({ ...existing, alt: existing.alt ?? o.alt ?? null }), deduplicated: true }
  }
  const p = await optimise(buf, checked.kind)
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
    variants, alt: o.alt ?? null, title: o.title ?? null, tags: [...cleanTags(o.tags), ...reservedTags(actor?.type === "api_client", o.staging)], source: o.source ?? "upload", source_url: o.source_url ?? null, uploaded_by: actor ? `${actor.type}:${actor.id}` : null,
  })
  return { asset: assetView(row), deduplicated: false, optimised: { input_bytes: buf.length, stored_bytes: total } }
}

/* ---------------------------------------------------------------- import from an https URL (SSRF-safe) */

/**
 * Downloads a public https image (ssrf-guard.ts: public addresses only, resolved once and pinned, every redirect hop
 * re-checked, 15 MB and 20 s limits). The response's Content-Type is returned so ingestImage can compare it with the bytes.
 */
export async function fetchExternalImage(rawUrl: string, deps: Partial<Pick<import("./ssrf-guard").GuardOptions, "lookup" | "request">> = {}) {
  return fetchPublicHttps(rawUrl, { maxBytes: MAX_INPUT_BYTES, ...deps })
}

/* ---------------------------------------------------------------- short-lived upload URLs */

const signKey = () => crypto.createHmac("sha256", process.env.APP_JWT_SECRET || process.env.JWT_SECRET || "dev-only-jwt_secret").update("sedra-media-upload").digest()
const used = new Map<string, number>()
export function createUploadToken(tenantId: string, actor: any, ttlMs = 15 * 60_000, staging?: { purpose?: string | null; crop?: string | null } | null) {
  const payload = Buffer.from(JSON.stringify({ t: tenantId, a: `${actor.type}:${actor.id}`, e: Date.now() + ttlMs, n: crypto.randomBytes(9).toString("base64url"), ...(staging && (staging.purpose || staging.crop) ? { s: staging } : {}) })).toString("base64url")
  const sig = crypto.createHmac("sha256", signKey()).update(payload).digest("base64url")
  return { token: `${payload}.${sig}`, expires_at: new Date(Date.now() + ttlMs).toISOString() }
}
export function redeemUploadToken(token: string) {
  const [payload, sig] = String(token).split(".")
  if (!payload || !sig) throw new FouladError("unauthenticated", "Invalid upload link")
  const want = crypto.createHmac("sha256", signKey()).update(payload).digest()
  const got = Buffer.from(sig, "base64url")
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new FouladError("unauthenticated", "Invalid upload link")
  const p = JSON.parse(Buffer.from(payload, "base64url").toString())
  if (Date.now() > p.e) throw new FouladError("unauthenticated", "The upload link expired", { reason: "expired" })
  if (used.has(p.n)) throw new FouladError("conflict", "The upload link was already used", { reason: "already_used" })
  used.set(p.n, p.e)
  for (const [k, e] of used) if (e < Date.now()) used.delete(k)
  const [type, id] = String(p.a).split(":")
  return { tenantId: p.t as string, actor: { type, id }, staging: (p.s ?? null) as { purpose?: string | null; crop?: string | null } | null }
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

/** Replaces one image URL by another everywhere in the website DRAFT (published site unchanged until publish). */
export async function replaceInDraft(c: C, tenantId: string, fromUrl: string, toUrl: string) {
  const [site] = await svc(c).listWebsites({ tenant_id: tenantId }, { take: 1 })
  if (!site) throw new FouladError("not_found", "No website yet")
  const s = JSON.stringify(site.draft)
  const count = s.split(fromUrl).length - 1
  if (!count) return { replaced: 0 }
  await writeSiteJson(c, site.id, { draft: JSON.parse(s.split(fromUrl).join(toUrl)) })
  return { replaced: count }
}

/* ---------------------------------------------------------------- non-destructive crop */

/**
 * A crop is a copy: the stored original is read back, the rectangle (fractions of its width and height) is cut out with
 * sharp, and the result goes through the same optimiser as an upload (<hash>-o.<ext> plus WebP 480/960/1600 sizes) as a
 * library row of its own, so every responsive-image consumer serves it unchanged. Same crop of the same image = same row.
 * The original row and files are never modified.
 */
export async function deriveCrop(c: C, tenantId: string, actor: any, parent: any, crop: Crop) {
  const sha = crypto.createHash("sha256").update(`${parent.sha256}:crop:${cropToString(crop)}`).digest("hex")
  const [existing] = await svc(c).listMediaAssets({ tenant_id: tenantId, sha256: sha }, { take: 1 })
  if (existing) return existing
  const src = await readStoredImage(parent.url)
  const checked = assertImage(src)
  const W = checked.width, H = checked.height
  const left = Math.min(W - 1, Math.round(crop.x * W)), top = Math.min(H - 1, Math.round(crop.y * H))
  const width = Math.max(1, Math.min(W - left, Math.round(crop.w * W))), height = Math.max(1, Math.min(H - top, Math.round(crop.h * H)))
  if (width < 16 || height < 16) throw new FouladError("invalid_input", "The crop is too small", { reason: "crop_too_small", min_px: 16 })
  const sharp = loadSharp()
  let cut: Buffer
  try { cut = await sharp(src, { limitInputPixels: 50_000_000 }).rotate().extract({ left, top, width, height }).png().toBuffer() } catch { throw new FouladError("invalid_input", "The image could not be cropped", { reason: "corrupt_image" }) }
  const p = await optimise(cut, "png")
  const total = p.original.body.length + p.variants.reduce((s, v) => s + v.body.length, 0)
  const allowance = await allowanceBytes(c, tenantId)
  if (allowance !== null) {
    const used = (await mediaUsage(c, tenantId)).used_bytes
    if (used + total > allowance) throw new FouladError("conflict", "The media storage allowance is full. Remove unused images (media.unused) or upgrade the plan.", { reason: "storage_full", used_bytes: used, allowance_bytes: allowance, needed_bytes: total })
  }
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const base = `media/${String(t.handle).toLowerCase()}/uploads/${sha.slice(0, 40)}`
  const url = await storeImage(c, `${base}-o.${p.original.ext}`, p.original.body, p.original.type)
  const variants: { width: number; format: string; bytes: number; url: string }[] = []
  for (const v of p.variants) variants.push({ width: v.width, format: "webp", bytes: v.body.length, url: await storeImage(c, `${base}-w${v.width}.webp`, v.body, "image/webp") })
  return svc(c).createMediaAssets({
    tenant_id: tenantId, sha256: sha, url, content_type: p.original.type, width: p.width, height: p.height, bytes: p.original.body.length, total_bytes: total, variants,
    alt: parent.alt ?? null, title: parent.title ?? null, tags: withSelected([`${RESERVED}derived=${parent.id}`, `${RESERVED}crop=${cropToString(crop)}`]), source: parent.source ?? "upload", source_url: null, uploaded_by: actor ? `${actor.type}:${actor.id}` : null,
  })
}
