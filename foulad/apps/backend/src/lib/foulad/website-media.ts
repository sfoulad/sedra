import { WEBSITE_MODULE } from "../../modules/website"
import { FouladError } from "./errors"
import { ingestImage, MAX_INPUT_BYTES } from "./media-library"
import { sniffImageKind } from "./image-validation"

/**
 * Website Studio artwork: the image slots of a website configuration, assigning a library image to one slot of the
 * DRAFT, and cropping a library image into a new one. Slot ids are the Studio's schema paths
 * (docs/contracts/website-studio.md): /home/sections/@<id>/image_url, .../images/<n>/url, /seo/image_url.
 * Logo and favicon belong to the business profile and are not slots here. Nothing here publishes.
 */
type C = any
type Alt = { en?: string; ar?: string } | null

export type Slot = {
  slot: string
  section_type: string | null
  url: string | null
  /** false: the slot has no alternative text (social sharing image). */
  takes_alt: boolean
  alt: Alt
  recommended_ratio: string | null
}
type Target = Slot & { patchKey: "home" | "pages" | "seo"; write: (url: string, alt: Alt) => void }

const ALT_FIELD: Record<string, string> = { hero: "image_alt", image_banner: "alt", split: "image_alt" }
const RATIO: Record<string, string> = { "hero:image_url": "16:7", "hero:image_mobile_url": "4:5", "image_banner:image_url": "16:7", "image_banner:image_mobile_url": "4:5" }
export const MAX_GALLERY_IMAGES = 24

/** Every place in a configuration that can hold artwork, empty ones included, with a writer into that same object. */
function targets(cfg: any): Target[] {
  const out: Target[] = []
  const sections = (list: any[] | undefined, base: string, patchKey: "home" | "pages") => {
    ;(list ?? []).forEach((s, i) => {
      const at = `${base}/${s.id ? `@${s.id}` : i}`
      const altKey = ALT_FIELD[s.type]
      if (altKey) {
        for (const field of s.type === "split" ? ["image_url"] : ["image_url", "image_mobile_url"]) {
          out.push({
            slot: `${at}/${field}`, section_type: s.type, url: s[field] ?? null, takes_alt: true, alt: s[altKey] ?? null, recommended_ratio: RATIO[`${s.type}:${field}`] ?? null, patchKey,
            write: (url, alt) => { s[field] = url; if (alt) s[altKey] = alt },
          })
        }
      }
      if (s.type === "gallery") {
        const images: any[] = s.images ?? []
        // One position past the end appends an image.
        for (let n = 0; n <= Math.min(images.length, MAX_GALLERY_IMAGES - 1); n++) {
          out.push({
            slot: `${at}/images/${n}/url`, section_type: s.type, url: images[n]?.url ?? null, takes_alt: true, alt: images[n]?.alt ?? null, recommended_ratio: null, patchKey,
            write: (url, alt) => { images[n] = { url, ...(alt ? { alt } : {}) }; s.images = images },
          })
        }
      }
    })
  }
  sections(cfg?.home?.sections, "/home/sections", "home")
  ;(cfg?.pages ?? []).forEach((p: any) => sections(p.sections, `/pages/@${p.slug}/sections`, "pages"))
  if (cfg) out.push({ slot: "/seo/image_url", section_type: null, url: cfg.seo?.image_url ?? null, takes_alt: false, alt: null, recommended_ratio: "1.91:1", patchKey: "seo", write: (url) => { cfg.seo = { ...(cfg.seo ?? {}), image_url: url } } })
  return out
}

const view = ({ patchKey: _p, write: _w, ...slot }: Target): Slot => slot
export const slotsOf = (cfg: unknown): Slot[] => targets(cfg).map(view)

/** A copy of the draft with one slot changed: the top-level patch to save, and the slot before and after. */
export function assignToSlot(draft: unknown, slot: string, url: string, alt: Alt) {
  const copy = JSON.parse(JSON.stringify(draft ?? {}))
  const target = targets(copy).find((t) => t.slot === slot)
  if (!target) throw new FouladError("not_found", "This website has no such image slot. Read website.media.slots.", { reason: "unknown_slot" })
  const before = { url: target.url, alt: target.alt }
  const finalAlt = target.takes_alt ? alt : null
  if (target.takes_alt && !(finalAlt?.en?.trim() && finalAlt?.ar?.trim())) throw new FouladError("invalid_input", "Give alternative text in English and in Arabic for this image", { reason: "alt_required" })
  target.write(url, finalAlt)
  return { patch: { [target.patchKey]: copy[target.patchKey] }, before, after: { url, alt: finalAlt } }
}

/** A library image of this business, or an active image of the platform's licensed library. */
export async function assignableImage(c: C, tenantId: string, id: string): Promise<{ url: string; alt: Alt }> {
  const svc = c.resolve(WEBSITE_MODULE)
  const [own] = await svc.listMediaAssets({ id, tenant_id: tenantId }, { take: 1 })
  const [a] = own ? [own] : await svc.listPlatformMedias({ id, status: "active" }, { take: 1 })
  if (!a) throw new FouladError("not_found", "Image not found in this business's library")
  return { url: a.url, alt: a.alt ?? null }
}

/* ---------------------------------------------------------------- crop */

/** Reads the stored original of a library image (the URL comes from the library row, never from the request). */
export const storedMedia = {
  read: async (url: string): Promise<Buffer> => {
    const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) }).catch(() => null)
    if (!r?.ok || Number(r.headers.get("content-length") ?? 0) > MAX_INPUT_BYTES) throw new FouladError("conflict", "The stored image could not be read. Try again.", { reason: "media_read_failed" })
    return Buffer.from(await r.arrayBuffer())
  },
}

export type Rect = { x: number; y: number; width: number; height: number }

/** Cuts a rectangle given as fractions (0 to 1) of the image. */
export async function cropBytes(buf: Buffer, r: Rect) {
  if (!sniffImageKind(buf)) throw new FouladError("invalid_input", "This file is not a supported image", { reason: "unsupported_type" })
  const sharp = require("sharp") as typeof import("sharp")
  const meta = await sharp(buf).metadata()
  const W = meta.width ?? 0, H = meta.height ?? 0
  const left = Math.round(r.x * W), top = Math.round(r.y * H)
  const width = Math.min(Math.round(r.width * W), W - left), height = Math.min(Math.round(r.height * H), H - top)
  if (width < 32 || height < 32) throw new FouladError("invalid_input", "The crop is too small; keep at least 32 by 32 pixels", { reason: "crop_too_small" })
  const img = sharp(buf).extract({ left, top, width, height })
  return meta.hasAlpha ? img.png().toBuffer() : img.jpeg({ quality: 95 }).toBuffer()
}

/** A cropped copy as a new library image; the original stays as it is. */
export async function cropAsset(c: C, actor: any, tenantId: string, id: string, rect: Rect) {
  const [a] = await c.resolve(WEBSITE_MODULE).listMediaAssets({ id, tenant_id: tenantId }, { take: 1 })
  if (!a) throw new FouladError("not_found", "Image not found in this business's library")
  const body = await cropBytes(await storedMedia.read(a.url), rect)
  return ingestImage(c, actor, tenantId, body, { source: a.source, alt: a.alt ?? null, title: a.title ?? null, tags: a.tags ?? [] })
}
