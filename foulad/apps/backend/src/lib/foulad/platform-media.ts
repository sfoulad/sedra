import crypto from "crypto"
import { WEBSITE_MODULE } from "../../modules/website"
import { FouladError } from "./errors"
import { storeObject } from "./profile"
import { MAX_INPUT_BYTES, optimise } from "./media-library"

/**
 * Platform licensed media library (shared platform capability).
 * - Owned by the platform: only platform administrators add or withdraw assets; every business can search and use them.
 * - Stored once, content-addressed (sha256), optimised like merchant uploads; businesses reference the URL, so using an
 *   image costs them no storage and does not count against their media allowance.
 * - Every asset needs a licence record (licence id, licence URL, author, source URL, verification date and person).
 *   Licences that require attribution carry the text the storefront must show.
 * - Withdrawn assets are no longer offered. Images already placed in a website keep working until the business replaces
 *   them (media.replace_in_draft), because the stored files are never deleted.
 */
type C = any
const svc = (c: C) => c.resolve(WEBSITE_MODULE)

/** Licences the platform accepts for redistribution inside merchant storefronts. Anything else needs an owner decision. */
export const ACCEPTED_LICENCES = ["CC0-1.0", "PDM-1.0", "CC-BY-4.0", "CC-BY-SA-4.0", "SEDRA-ORIGINAL", "SEDRA-COMMISSIONED"] as const
const ATTRIBUTION_LICENCES = new Set(["CC-BY-4.0", "CC-BY-SA-4.0"])

export function platformAssetView(a: any) {
  return {
    id: a.id, url: a.url, content_type: a.content_type, width: a.width, height: a.height, bytes: a.bytes,
    variants: a.variants ?? [], srcset: (a.variants ?? []).map((v: any) => `${v.url} ${v.width}w`).join(", ") || null,
    title: a.title ?? null, alt: a.alt ?? null, tags: a.tags ?? [], collection: a.collection ?? null,
    licence: { id: a.licence_id, url: a.licence_url, author: a.author, source_url: a.source_url, attribution_required: !!a.attribution_required, attribution_text: a.attribution_text ?? null, verified_at: a.verified_at },
    status: a.status,
  }
}

export type AddInput = {
  licence_id: string; licence_url: string; author: string; source_url: string; verified_at: string
  attribution_text?: string | null; title?: { en?: string; ar?: string } | null; alt?: { en?: string; ar?: string } | null
  tags?: string[]; collection?: string | null
}

export function validateLicence(i: AddInput) {
  if (!(ACCEPTED_LICENCES as readonly string[]).includes(i.licence_id)) throw new FouladError("invalid_input", `Licence ${i.licence_id} is not accepted for the platform library`, { reason: "licence_not_accepted", accepted: ACCEPTED_LICENCES })
  if (!/^https:\/\//.test(i.licence_url) || !/^https:\/\//.test(i.source_url)) throw new FouladError("invalid_input", "The licence and source links must be https URLs", { reason: "licence_links_required" })
  if (!i.author.trim()) throw new FouladError("invalid_input", "The author is required", { reason: "author_required" })
  if (Number.isNaN(Date.parse(i.verified_at))) throw new FouladError("invalid_input", "verified_at must be a date", { reason: "verified_at_invalid" })
  if (ATTRIBUTION_LICENCES.has(i.licence_id) && !i.attribution_text?.trim()) throw new FouladError("invalid_input", "This licence requires attribution text", { reason: "attribution_text_required" })
}

export async function addPlatformImage(c: C, actor: any, buf: Buffer, i: AddInput) {
  validateLicence(i)
  if (!buf.length) throw new FouladError("invalid_input", "Empty file")
  if (buf.length > MAX_INPUT_BYTES) throw new FouladError("invalid_input", "The image is larger than 15 MB", { reason: "too_large", max_bytes: MAX_INPUT_BYTES })
  const sha = crypto.createHash("sha256").update(buf).digest("hex")
  const [existing] = await svc(c).listPlatformMedias({ sha256: sha }, { take: 1 })
  if (existing) return { asset: platformAssetView(existing), deduplicated: true }
  const p = await optimise(buf)
  const total = p.original.body.length + p.variants.reduce((s, v) => s + v.body.length, 0)
  const base = `media/_platform/library/${sha.slice(0, 40)}`
  const url = await storeObject(c, `${base}-o.${p.original.ext}`, p.original.body, p.original.type)
  const variants: any[] = []
  for (const v of p.variants) variants.push({ width: v.width, format: "webp", bytes: v.body.length, url: await storeObject(c, `${base}-w${v.width}.webp`, v.body, "image/webp") })
  const row = await svc(c).createPlatformMedias({
    sha256: sha, url, content_type: p.original.type, width: p.width, height: p.height, bytes: p.original.body.length, total_bytes: total, variants,
    title: i.title ?? null, alt: i.alt ?? null, tags: i.tags ?? [], collection: i.collection ?? null,
    licence_id: i.licence_id, licence_url: i.licence_url, author: i.author.trim(), source_url: i.source_url,
    attribution_required: ATTRIBUTION_LICENCES.has(i.licence_id), attribution_text: i.attribution_text ?? null,
    verified_at: new Date(i.verified_at).toISOString(), verified_by: actor ? `${actor.type}:${actor.id}` : "platform",
  })
  return { asset: platformAssetView(row), deduplicated: false, optimised: { input_bytes: buf.length, stored_bytes: total } }
}

export async function searchPlatformMedia(c: C, o: { q?: string; collection?: string; limit: number; offset: number }) {
  const rows = await svc(c).listPlatformMedias({ status: "active", ...(o.collection ? { collection: o.collection } : {}) }, { take: 2000, order: { created_at: "DESC" } })
  const q = o.q?.toLowerCase()
  const hit = rows.filter((a: any) => !q || JSON.stringify([a.title, a.alt, a.tags, a.collection]).toLowerCase().includes(q))
  return { count: hit.length, assets: hit.slice(o.offset, o.offset + o.limit).map(platformAssetView) }
}

export async function getPlatformMedia(c: C, id: string) {
  const [a] = await svc(c).listPlatformMedias({ id, status: "active" }, { take: 1 })
  if (!a) throw new FouladError("not_found", "Image not found in the platform library")
  return platformAssetView(a)
}

export async function withdrawPlatformMedia(c: C, id: string, reason: string) {
  const [a] = await svc(c).listPlatformMedias({ id }, { take: 1 })
  if (!a) throw new FouladError("not_found", "Image not found in the platform library")
  const u = await svc(c).updatePlatformMedias({ id, status: "withdrawn", withdrawn_reason: reason })
  return platformAssetView(u)
}
