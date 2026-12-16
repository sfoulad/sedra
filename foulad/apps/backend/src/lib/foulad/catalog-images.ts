import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * Responsive WebP sizes for imported catalog photos stored at media/<business>/products/<name>.<png|jpg>.
 *
 * The originals and the product records are never changed. The sizes are written next to the original as
 * <name>-w480.webp, -w960.webp and -w1600.webp (the same widths the media library makes for uploads). The storefront
 * offers them through srcset only when its CATALOG_IMAGE_SIZES switch is on, which is turned on after this run
 * reports no errors and no missing sizes.
 *
 * Three callers share optimiseCatalogImages:
 * - the operator script src/scripts/optimise-catalog-images.ts (dry run by default; writes only with apply);
 * - the product.created / product.updated subscriber (subscribers/catalog-image-sizes.ts), which makes the sizes of
 *   the product that just changed (D14);
 * - the repair sweep job (jobs/catalog-image-repair.ts), which finds and makes any size still missing (products
 *   imported straight into the database, a failed subscriber run, a size deleted by hand).
 * Never at startup or as a migration. Writes go only to the derived -w<width>.webp keys; the media Worker refuses
 * any other products/ key. The automatic callers need MEDIA_INGEST_URL and MEDIA_INGEST_TOKEN (without them they do
 * nothing) and stop when CATALOG_IMAGES_AUTO=0.
 */
/** Same widths as media-library VARIANT_WIDTHS and the media Worker key pattern (kept local so this file stays light). */
export const CATALOG_WIDTHS = [480, 960, 1600] as const
export const PRODUCT_IMAGE = /^media\/[a-z0-9][a-z0-9-]{1,62}\/products\/([A-Za-z0-9_-]{1,120})\.(png|jpe?g)$/i

/** The only keys this module may write: the derived sizes, never an original. Mirrors the media Worker's PRODUCT_VARIANT. */
export const PRODUCT_SIZE_KEY = /^media\/[a-z0-9][a-z0-9-]{1,62}\/products\/[A-Za-z0-9_-]{1,120}-w(480|960|1600)\.webp$/

export const mediaPublicBase = (env: Record<string, string | undefined> = process.env) =>
  (env.MEDIA_PUBLIC_URL || "https://media.sedra.one").replace(/\/$/, "")

/** The object key of a catalog photo URL on our media host, and the keys of its sizes; null for anything else. */
export function catalogVariantKeys(url: string, base: string) {
  const p = base + "/"
  if (typeof url !== "string" || !url.startsWith(p)) return null
  const key = url.slice(p.length)
  if (key.includes("..") || !PRODUCT_IMAGE.test(key)) return null
  const stem = key.replace(/\.(png|jpe?g)$/i, "")
  return { key, handle: key.split("/")[1], variants: CATALOG_WIDTHS.map((width) => ({ width, key: `${stem}-w${width}.webp` })) }
}

export type CatalogImageDeps = {
  /** URLs of product images and thumbnails (deduplicated by the caller or here). */
  listImageUrls: () => Promise<string[]>
  /** True when the public object exists. */
  exists: (url: string) => Promise<boolean>
  /** Downloads the original (read-only). */
  download: (url: string) => Promise<Buffer>
  /** Makes one WebP size (in memory). */
  resize: (original: Buffer, width: number) => Promise<Buffer>
  /** Writes one object (R2 through the media Worker's authenticated ingest). Called only when apply is true. */
  put: (key: string, body: Buffer) => Promise<void>
}

/**
 * apply: write the missing sizes (default false = dry run).
 * measure: in a dry run, download each original that has missing sizes and make the sizes in memory (nothing is
 * written) to report the savings and the storage the sizes would add. Default true; false makes a count-only dry run.
 */
export type CatalogImageOptions = {
  apply?: boolean; measure?: boolean; tenantHandles?: string[]; base?: string; maxImages?: number
  /** Images checked at the same time (default 1). The repair sweep uses a few, the HEAD checks dominate its time. */
  concurrency?: number
}

type Width = (typeof CATALOG_WIDTHS)[number]
const zeroByWidth = () => Object.fromEntries(CATALOG_WIDTHS.map((w) => [w, 0])) as Record<Width, number>

export async function optimiseCatalogImages(deps: CatalogImageDeps, o: CatalogImageOptions = {}) {
  const base = o.base ?? mediaPublicBase()
  const measure = !o.apply && o.measure !== false
  const out = {
    mode: o.apply ? "apply" : "dry_run", images: 0, complete: 0, missing_sizes: 0, created: 0, skipped_not_catalog: 0, skipped_other_tenant: 0,
    /** Savings report (dry run with measure; apply reports the same for what it wrote). Bytes. */
    measured_images: 0,
    original_bytes: 0,
    size_bytes: zeroByWidth(),
    /** Extra R2 storage the missing sizes add; originals stay, so this is purely additive. */
    added_storage_bytes: 0,
    /** Bytes saved per full view of every measured image when a browser picks this width instead of the original. */
    saved_per_view_bytes: zeroByWidth(),
    errors: [] as string[],
  }
  // Which images to look at (cheap, no I/O): catalog photos of the wanted businesses, at most maxImages.
  const targets: Array<{ url: string; k: NonNullable<ReturnType<typeof catalogVariantKeys>> }> = []
  for (const url of [...new Set(await deps.listImageUrls())]) {
    const k = catalogVariantKeys(url, base)
    if (!k) { out.skipped_not_catalog++; continue }
    if (o.tenantHandles && !o.tenantHandles.includes(k.handle)) { out.skipped_other_tenant++; continue }
    if (o.maxImages !== undefined && targets.length >= o.maxImages) break
    targets.push({ url, k })
  }
  out.images = targets.length
  const one = async ({ url, k }: (typeof targets)[number]) => {
    const missing: typeof k.variants = []
    for (const v of k.variants) if (!(await deps.exists(`${base}/${v.key}`))) missing.push(v)
    if (!missing.length) { out.complete++; return }
    out.missing_sizes += missing.length
    if (!o.apply && !measure) return
    try {
      const original = await deps.download(url)
      const made: Array<{ width: Width; key: string; body: Buffer }> = []
      for (const v of missing) made.push({ width: v.width, key: v.key, body: await deps.resize(original, v.width) })
      out.measured_images++
      out.original_bytes += original.length
      for (const m of made) {
        out.size_bytes[m.width] += m.body.length
        out.added_storage_bytes += m.body.length
        out.saved_per_view_bytes[m.width] += Math.max(0, original.length - m.body.length)
      }
      if (o.apply) for (const m of made) { await deps.put(m.key, m.body); out.created++ }
    } catch (e: any) {
      out.errors.push(`${k.key}: ${String(e?.message ?? e).slice(0, 200)}`)
    }
  }
  const queue = [...targets]
  const workers = Array.from({ length: Math.max(1, Math.min(o.concurrency ?? 1, 16, queue.length || 1)) }, async () => {
    for (let t = queue.shift(); t; t = queue.shift()) await one(t)
  })
  await Promise.all(workers)
  return out
}

/** One readable line per width for the operator log (savings per view of every measured image, in MB and percent). */
export function savingsSummary(r: Awaited<ReturnType<typeof optimiseCatalogImages>>) {
  const mb = (n: number) => (n / 1024 / 1024).toFixed(2)
  const pct = (n: number) => (r.original_bytes ? Math.round((100 * n) / r.original_bytes) : 0)
  return CATALOG_WIDTHS.map((w) => `w${w}: ${mb(r.size_bytes[w])} MB (saves ${mb(r.saved_per_view_bytes[w])} MB per view of all, ${pct(r.saved_per_view_bytes[w])}%)`).join("; ") +
    `; originals ${mb(r.original_bytes)} MB over ${r.measured_images} images; added R2 storage ${mb(r.added_storage_bytes)} MB`
}

/** Largest original the script downloads (the media library accepts 15 MB uploads). */
export const MAX_ORIGINAL_BYTES = 25 * 1024 * 1024

/** Real dependencies: Postgres for image URLs, the public media host for reads, sharp and the media ingest for writes. */
/** Which products' images to list: all live products (default), only these ids, and/or only those changed since a time. */
export type CatalogImageScope = { productIds?: string[]; changedSince?: Date }

export async function liveCatalogImageDeps(c: any, env: Record<string, string | undefined> = process.env, scope: CatalogImageScope = {}): Promise<CatalogImageDeps> {
  const base = mediaPublicBase(env)
  const ingest = env.MEDIA_INGEST_URL?.replace(/\/$/, "")
  const token = env.MEDIA_INGEST_TOKEN
  const sharp = (await import("sharp")).default
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  return {
    listImageUrls: async () => {
      // Product images and product thumbnails (the storefront renders both through Pic), live products only.
      const ids = scope.productIds ?? []
      if (scope.productIds && !ids.length) return []
      const where = (ph: string[]) => [ids.length ? `and p.id in (${ids.map(() => "?").join(",")})` : "", scope.changedSince ? `and (${ph.join(" or ")})` : ""].join(" ")
      const since = scope.changedSince?.toISOString()
      const scoped = (n: number) => [...ids, ...(since ? Array(n).fill(since) : [])]
      const { rows } = await pg.raw(
        `select distinct u.url from (
           select i.url from image i join product p on p.id = i.product_id where i.deleted_at is null and p.deleted_at is null ${where(["i.updated_at >= ?", "p.updated_at >= ?"])}
           union select p.thumbnail as url from product p where p.deleted_at is null and p.thumbnail is not null ${where(["p.updated_at >= ?"])}
         ) u where u.url like ? order by u.url`,
        [...scoped(2), ...scoped(1), `${base}/media/%/products/%`]
      )
      return rows.map((r: any) => String(r.url))
    },
    exists: async (url) => !!(await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(10_000) }).catch(() => null))?.ok,
    download: async (url) => {
      const r = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: "error" })
      if (!r.ok) throw new Error(`original HTTP ${r.status}`)
      if (Number(r.headers.get("content-length") ?? 0) > MAX_ORIGINAL_BYTES) throw new Error("original larger than 25 MB")
      const buf = Buffer.from(await r.arrayBuffer())
      if (buf.length > MAX_ORIGINAL_BYTES) throw new Error("original larger than 25 MB")
      return buf
    },
    resize: async (buf, width) => sharp(buf, { failOn: "none", limitInputPixels: 50_000_000 }).rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 78 }).toBuffer(),
    put: async (key, body) => {
      // Defence in depth: only derived size keys are ever written (the media Worker enforces the same).
      if (!PRODUCT_SIZE_KEY.test(key)) throw new Error(`refusing to write a non-size key: ${key}`)
      if (!ingest || !token) throw new Error("MEDIA_INGEST_URL and MEDIA_INGEST_TOKEN are not set")
      const r = await fetch(`${ingest}/${key}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "image/webp" }, body: new Uint8Array(body), signal: AbortSignal.timeout(20_000) })
      if (!r.ok) throw new Error(`upload HTTP ${r.status}`)
    },
  }
}

/** The automatic callers (subscriber, repair sweep) run only when the media ingest is configured and CATALOG_IMAGES_AUTO is not 0. */
export const catalogImagesAutoEnabled = (env: Record<string, string | undefined> = process.env) =>
  env.CATALOG_IMAGES_AUTO !== "0" && !!env.MEDIA_INGEST_URL && (env.MEDIA_INGEST_TOKEN ?? "").length >= 32

type Logger = { info: (m: string) => void; warn: (m: string) => void }
const summary = (r: Awaited<ReturnType<typeof optimiseCatalogImages>>) => JSON.stringify({ images: r.images, complete: r.complete, missing_sizes: r.missing_sizes, created: r.created, error_count: r.errors.length, errors: r.errors.slice(0, 5) })

/**
 * Subscriber path: makes every missing size of the given products' catalog photos. Never throws (an event handler must
 * not fail the product write); returns null when automatic sizing is off.
 */
export async function optimiseProductImages(container: any, productIds: string[], o: { env?: Record<string, string | undefined>; deps?: CatalogImageDeps; logger?: Logger } = {}) {
  const env = o.env ?? process.env
  const logger: Logger = o.logger ?? container.resolve("logger")
  if (!catalogImagesAutoEnabled(env) || !productIds.length) return null
  try {
    const deps = o.deps ?? (await liveCatalogImageDeps(container, env, { productIds }))
    const r = await optimiseCatalogImages(deps, { apply: true, measure: false, base: mediaPublicBase(env), concurrency: 3 })
    if (r.created || r.errors.length) logger[r.errors.length ? "warn" : "info"](`[sedra] catalog image sizes for ${productIds.length} product(s): ${summary(r)}`)
    return r
  } catch (e: any) {
    logger.warn(`[sedra] catalog image sizes failed (the repair sweep will retry): ${String(e?.message ?? e).slice(0, 200)}`)
    return null
  }
}

/** Hours of changes the hourly sweep looks back over; the daily full sweep (hour 3 UTC) looks at every product. */
export const REPAIR_RECENT_HOURS = 48
export const REPAIR_FULL_HOUR_UTC = 3
export const REPAIR_MAX_IMAGES = 600

/**
 * Repair sweep: finds sizes still missing and makes them. Hourly it covers products changed in the last 48 hours; once a
 * day (03:xx UTC) it covers the whole catalog (products written straight into the database never fire an event).
 */
export async function repairCatalogImages(container: any, o: { env?: Record<string, string | undefined>; now?: Date; deps?: CatalogImageDeps; logger?: Logger } = {}) {
  const env = o.env ?? process.env
  const now = o.now ?? new Date()
  const logger: Logger = o.logger ?? container.resolve("logger")
  if (!catalogImagesAutoEnabled(env)) return { skipped: "catalog image sizes are off (CATALOG_IMAGES_AUTO=0 or the media ingest is not configured)" }
  const full = now.getUTCHours() === REPAIR_FULL_HOUR_UTC
  const changedSince = full ? undefined : new Date(now.getTime() - REPAIR_RECENT_HOURS * 3600_000)
  const deps = o.deps ?? (await liveCatalogImageDeps(container, env, { changedSince }))
  const r = await optimiseCatalogImages(deps, { apply: true, measure: false, base: mediaPublicBase(env), maxImages: REPAIR_MAX_IMAGES, concurrency: 6 })
  logger[r.errors.length ? "warn" : "info"](`[sedra] catalog image repair (${full ? "full" : `changed in the last ${REPAIR_RECENT_HOURS} h`}): ${summary(r)}`)
  // A truncated sweep (more images than the cap) is picked up by the next run; the full one rotates nothing, so say so.
  return { mode: full ? "full" : "recent", images: r.images, complete: r.complete, missing_sizes: r.missing_sizes, created: r.created, error_count: r.errors.length, capped: r.images >= REPAIR_MAX_IMAGES }
}
