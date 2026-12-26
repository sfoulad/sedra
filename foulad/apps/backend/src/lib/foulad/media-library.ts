import crypto from "crypto"
import dns from "dns/promises"
import https from "https"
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
import { studioEnabled } from "./website-studio-access"
import { draftRevision, updateDraft, type ChangedBy } from "./website"
import { imageUrls } from "./apple-fm/resolve"
import { contentError } from "./website-content"
import { PROFILE_OWNED_BRANDING_KEYS, isAiAssisted } from "./apple-fm/shapes"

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

export type SniffedImage = "png" | "jpeg" | "webp" | "avif" | "gif" | "tiff"

/** The image type by its first bytes. Only these reach the image decoder; anything else (SVG, HTML) is refused. */
export function sniffImage(b: Buffer): SniffedImage | null {
  if (b.length > 12 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return "png"
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg"
  if (b.length > 6 && ["GIF87a", "GIF89a"].includes(b.toString("ascii", 0, 6))) return "gif"
  if (b.length > 8 && [0x49492a00, 0x4d4d002a].includes(b.readUInt32BE(0))) return "tiff"
  if (b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "webp"
  if (b.length > 16 && b.toString("ascii", 4, 8) === "ftyp") {
    const box = Math.min(b.readUInt32BE(0), b.length, 64)
    for (let i = 8; i + 4 <= box; i += 4) if (i !== 12 && ["avif", "avis"].includes(b.toString("ascii", i, i + 4))) return "avif"
  }
  return null
}

const unsupported = () => new FouladError("invalid_input", "Use a PNG, JPEG, WebP or AVIF image (convert HEIC to JPEG first)", { reason: "unsupported_type" })

/** A declared image type (Content-Type, file metadata) must agree with the content. Generic types are ignored. */
export function assertDeclaredType(buf: Buffer, declared: string | null | undefined) {
  const d = String(declared ?? "").split(";")[0].trim().toLowerCase().replace("image/jpg", "image/jpeg").replace(/^image\/tif$/, "image/tiff")
  if (!d.startsWith("image/")) return
  const real = sniffImage(buf)
  if (!real) throw unsupported()
  if (d !== `image/${real}`) throw new FouladError("invalid_input", "The image content does not match its type", { reason: "type_mismatch" })
}

/** `studio`: a Website Studio business takes PNG, JPEG, WebP and AVIF only; every other business also keeps GIF and TIFF. */
export async function optimise(buf: Buffer, { studio = false }: { studio?: boolean } = {}) {
  const type = sniffImage(buf)
  if (!type || (studio && (type === "gif" || type === "tiff"))) throw unsupported()
  const sharp = loadSharp()
  let img = sharp(buf, { failOn: "error", limitInputPixels: 50_000_000 })
  let meta
  try { meta = await img.metadata() } catch { throw new FouladError("invalid_input", "This file is not a supported image", { reason: "unsupported_type" }) }
  // libvips reports AVIF as "heif".
  if (!["png", "jpeg", "webp", "avif", "heif", "gif", "tiff"].includes(String(meta.format))) throw unsupported()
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
  const p = await optimise(buf, { studio: await studioEnabled(c, tenantId) })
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

const blocked = new net.BlockList()
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) blocked.addSubnet(a, p, "ipv4")
for (const [a, p] of [["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]] as const) blocked.addSubnet(a, p, "ipv6")

/** True for any address that is not a public one (also IPv4-mapped IPv6, which the IPv4 rules cover). */
export function privateIp(ip: string) {
  if (net.isIPv4(ip)) return blocked.check(ip, "ipv4")
  return !net.isIPv6(ip) || blocked.check(ip, "ipv6")
}

type Address = { address: string; family: number }
type Fetched = { status: number; location: string | null; length: number; body: AsyncIterable<Uint8Array>; discard: () => void }

/** Network access of the importer, replaceable in tests. The connection goes only to the address that was checked. */
export const importNet = {
  resolve: (host: string): Promise<Address[]> => dns.lookup(host, { all: true }),
  get: (url: URL, pinned: Address, signal: AbortSignal): Promise<Fetched> =>
    new Promise((resolve, reject) => {
      const req = https.request(url, {
        method: "GET", signal, agent: false, headers: { "user-agent": "SedraMediaImport/1.0", accept: "image/*" },
        lookup: ((_h: string, o: any, cb: any) => (o?.all ? cb(null, [pinned]) : cb(null, pinned.address, pinned.family))) as any,
      }, (res) => resolve({ status: res.statusCode ?? 0, location: res.headers.location ?? null, length: Number(res.headers["content-length"] ?? 0), body: res, discard: () => res.destroy() }))
      req.on("error", reject)
      req.end()
    }),
}

export async function fetchExternalImage(rawUrl: string) {
  let url = new URL(rawUrl)
  const downloadFailed = (status?: number) => new FouladError("conflict", status ? `The image could not be downloaded (HTTP ${status})` : "The image could not be downloaded", { reason: "download_failed" })
  const tooLarge = () => new FouladError("invalid_input", "The image is larger than 15 MB", { reason: "too_large" })
  for (let hop = 0; hop < 4; hop++) {
    if (url.protocol !== "https:") throw new FouladError("invalid_input", "Only https links can be imported", { reason: "https_only" })
    const notAllowed = () => new FouladError("invalid_input", "This link cannot be imported", { reason: "url_not_allowed" })
    if (url.username || url.password || (url.port && url.port !== "443")) throw notAllowed()
    const host = url.hostname.replace(/^\[|\]$/g, "")
    const addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await importNet.resolve(host).catch(() => [] as Address[])
    if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw notAllowed()
    const r = await importNet.get(url, addrs[0], AbortSignal.timeout(15_000)).catch(() => null)
    if (!r) throw downloadFailed()
    if (r.status >= 300 && r.status < 400 && r.location) { r.discard(); url = new URL(r.location, url); continue }
    if (r.status < 200 || r.status >= 300) { r.discard(); throw downloadFailed(r.status) }
    if (r.length > MAX_INPUT_BYTES) { r.discard(); throw tooLarge() }
    const chunks: Buffer[] = []
    let n = 0
    for await (const ch of r.body) {
      n += ch.length
      if (n > MAX_INPUT_BYTES) { r.discard(); throw tooLarge() }
      chunks.push(Buffer.from(ch))
    }
    return { body: Buffer.concat(chunks), final_url: url.toString() }
  }
  throw new FouladError("invalid_input", "Too many redirects", { reason: "too_many_redirects" })
}

/* ---------------------------------------------------------------- short-lived upload URLs */

const signKey = () => crypto.createHmac("sha256", process.env.APP_JWT_SECRET || process.env.JWT_SECRET || "dev-only-jwt_secret").update("sedra-media-upload").digest()
const used = new Map<string, number>()
export function createUploadToken(tenantId: string, actor: any, ttlMs = 15 * 60_000) {
  const payload = Buffer.from(JSON.stringify({ t: tenantId, a: `${actor.type}:${actor.id}`, e: Date.now() + ttlMs, n: crypto.randomBytes(9).toString("base64url") })).toString("base64url")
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

/**
 * Replaces one image URL by another in every image field of the website DRAFT that holds exactly that URL (published
 * site unchanged until publish). Only image values change; the result goes through updateDraft like any other edit.
 * An edit saved in between is never overwritten: the replacement starts again on the newer draft.
 */
export async function replaceInDraft(c: C, tenantId: string, fromUrl: string, toUrl: string, changedBy: ChangedBy) {
  for (let attempt = 1; ; attempt++) {
    const [site] = await svc(c).listWebsites({ tenant_id: tenantId }, { take: 1 })
    if (!site) throw new FouladError("not_found", "No website yet")
    const draft = JSON.parse(JSON.stringify(site.draft))
    const found = imageUrls(draft).filter((f) => f.url === fromUrl)
    if (!found.length) return { replaced: 0 }
    // The logo and favicon belong to the business profile for automated changes, as in website.update_draft.
    const automated = changedBy.type === "ai_assistant" || isAiAssisted(changedBy.assisted_by)
    const owned = automated ? found.filter((f) => f.path[0] === "branding" && (PROFILE_OWNED_BRANDING_KEYS as readonly string[]).includes(String(f.path[1]))) : []
    if (owned.length) throw contentError(owned.map((f) => ({ pointer: "/" + f.path.join("/"), code: "profile_owned_key", message: `${f.path.join(".")} belongs to the business profile. Change it with business.profile.update` })))
    for (const f of found) f.path.slice(0, -1).reduce((v: any, k) => v[k], draft)[f.path[f.path.length - 1]] = toUrl
    try {
      await updateDraft(c, tenantId, draft, undefined, draftRevision(site.draft), changedBy)
      return { replaced: found.length }
    } catch (e: any) {
      if (e?.details?.reason !== "revision_conflict" || attempt >= 8) throw e
    }
  }
}
