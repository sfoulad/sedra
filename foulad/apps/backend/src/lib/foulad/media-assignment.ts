import { z } from "zod"
import { WEBSITE_MODULE } from "../../modules/website"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { audit } from "./admin-audit"
import { PLATFORM_MEDIA_BASE } from "./themes/presets"
import { requireAlt } from "./image-validation"
import { CropRect, PURPOSES, cropToString, isCandidate, withSelected, type Crop } from "./media-staging"
import { deriveCrop } from "./media-library"
import { draftRevision, getSite, updateDraft, validateDraft, type ChangedBy } from "./website"

/**
 * Website media rules, enforced where every website write ends (updateDraft) and by the explicit assignment step.
 * Website content may reference only: the business's own media-library assets (by URL they were given), Sedra's platform
 * theme photographs, the business's own product photos, or an image the website already shows. Never an external URL, never
 * another business's file, and never a candidate (assistant-uploaded image) that nobody selected.
 */
type C = any
const IMAGE_KEYS = new Set(["image_url", "image_mobile_url", "logo_url", "logo_dark", "favicon_url"])
const mediaBase = () => (process.env.MEDIA_PUBLIC_URL || "https://media.sedra.one").replace(/\/$/, "")

function imageFields(value: unknown) {
  const found: Array<{ url: string; pointer: string }> = []
  const go = (v: any, path: Array<string | number>) => {
    if (Array.isArray(v)) return v.forEach((x, i) => go(x, [...path, i]))
    if (!v || typeof v !== "object") return
    for (const [k, x] of Object.entries(v)) {
      const next = [...path, k]
      if (typeof x === "string" && (IMAGE_KEYS.has(k) || (k === "url" && typeof path[path.length - 1] === "number" && path[path.length - 2] === "images"))) found.push({ url: x, pointer: "/" + next.join("/") })
      else go(x, next)
    }
  }
  go(value, [])
  return found
}
/** The original's URL candidates for a media URL (a size <base>-w<width>.webp belongs to <base>-o.<ext>). */
const originals = (u: string) => { const m = /^(.*)-w\d{2,4}\.webp$/.exec(u); return m ? [u, `${m[1]}-o.jpg`, `${m[1]}-o.png`, `${m[1]}-o.webp`] : [u] }

export async function websiteMediaIssues(c: C, tenantId: string, value: unknown, existing: unknown[]) {
  const known = new Set(existing.flatMap((x) => imageFields(x).map((f) => f.url)))
  const fresh = imageFields(value).filter((f) => !known.has(f.url) && !f.url.startsWith(PLATFORM_MEDIA_BASE))
  if (!fresh.length) return []
  let own: string | null = null
  const ownProducts = async () => {
    if (own === null) { const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId); own = `${mediaBase()}/media/${String(t.handle).toLowerCase()}/products/` }
    return own
  }
  const urls = [...new Set(fresh.flatMap((f) => originals(f.url)))]
  const assets: any[] = await c.resolve(WEBSITE_MODULE).listMediaAssets({ tenant_id: tenantId, url: urls }, { take: urls.length })
  const byUrl = new Map(assets.map((a) => [a.url as string, a]))
  const issues: Array<{ pointer: string; code: string; message: string }> = []
  // Sedra's licensed platform library (media.library.search tells clients to use these URLs) and the business's own product photos.
  let platform: Set<string> | null = null
  let productPhotos: Set<string> | null = null
  const platformUrls = async () => (platform ??= new Set(((await c.resolve(WEBSITE_MODULE).listPlatformMedias({ url: urls }, { take: urls.length, select: ["url"] })) as any[]).map((a) => a.url as string)))
  const photos = async () => {
    if (productPhotos) return productPhotos
    const { TenantScope } = require("./scope") as typeof import("./scope")
    const { ContainerRegistrationKeys } = require("@medusajs/framework/utils") as typeof import("@medusajs/framework/utils")
    const pids: string[] = await TenantScope.productIds(c, tenantId)
    const { data } = pids.length ? await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["thumbnail", "images.url"], filters: { id: pids } }) : { data: [] }
    return (productPhotos = new Set((data as any[]).flatMap((p) => [p.thumbnail, ...(p.images ?? []).map((i: any) => i.url)]).filter((x) => typeof x === "string")))
  }
  for (const f of fresh) {
    const u = f.url
    const asset = originals(u).map((x) => byUrl.get(x)).find(Boolean)
    if (!asset) {
      if (u.startsWith(await ownProducts()) && !u.includes("..") && !u.includes("?")) continue
      const pl = await platformUrls()
      if (originals(u).some((x) => pl.has(x))) continue
      if ((await photos()).has(u)) continue
      issues.push({ pointer: f.pointer, code: "url_not_in_media_library", message: "Images must come from the business's media library" })
    } else if (isCandidate(asset)) issues.push({ pointer: f.pointer, code: "media_not_selected", message: "This image was uploaded by an assistant and has not been selected yet. Select it with media.assign_to_draft" })
  }
  return issues
}

/** Throws the standard draft validation error when the new content references media it may not. Called by updateDraft. */
export async function assertWebsiteMedia(c: C, tenantId: string, value: unknown, existing: unknown[]) {
  const issues = await websiteMediaIssues(c, tenantId, value, existing)
  if (issues.length) throw new FouladError("invalid_input", "The website change did not pass validation", { reason: "draft_validation_failed", issues })
}

/* ------------------------------------------------------------------ assignment */

const SAFE_SEG = /^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_@.-]{1,60}$/
type Slot = { parent: any; key: string; top: string; altKey: string | null; kind: string }

/** Finds the image field a studio path addresses; only real image fields are accepted (profile-owned logo and favicon are not). */
export function resolveImageSlot(draft: any, path: string): Slot {
  const bad = (m: string) => new FouladError("invalid_input", m, { reason: "invalid_target" })
  if (!path.startsWith("/")) throw bad("Use a path such as /home/sections/@<section id>/image_url")
  const segs = path.slice(1).split("/")
  if (segs.length < 2 || segs.some((s) => !SAFE_SEG.test(s))) throw bad("Invalid image path")
  let node = draft
  for (const s of segs.slice(0, -1)) {
    if (Array.isArray(node)) {
      node = s.startsWith("@") ? node.find((x: any) => x && (x.id === s.slice(1) || x.slug === s.slice(1))) : node[Number(s)]
    } else node = node && typeof node === "object" && Object.prototype.hasOwnProperty.call(node, s) ? node[s] : undefined
    if (node === undefined || node === null) throw new FouladError("not_found", "That place does not exist in the website draft", { reason: "target_not_found" })
  }
  const key = segs[segs.length - 1]
  const parentPath = "/" + segs.slice(0, -1).join("/")
  if (!node || typeof node !== "object" || Array.isArray(node)) throw bad("Invalid image path")
  const top = segs[0]
  if (["image_url", "image_mobile_url"].includes(key) && ["hero", "image_banner", "split"].includes(node.type))
    return { parent: node, key, top, kind: node.type, altKey: key === "image_url" ? (node.type === "image_banner" ? "alt" : "image_alt") : null }
  if (key === "url" && /\/images\/\d+$/.test(parentPath) && top === "home" || key === "url" && /\/images\/\d+$/.test(parentPath) && top === "pages")
    return { parent: node, key, top, kind: "gallery", altKey: "alt" }
  if (parentPath === "/seo" && key === "image_url") return { parent: node, key, top, kind: "seo", altKey: null }
  if (parentPath === "/branding" && key === "logo_dark") return { parent: node, key, top, kind: "branding", altKey: null }
  throw bad("This place does not hold an assignable image (logo and favicon belong to the business profile)")
}

export const AssignInput = z.object({
  asset_id: z.string().min(3).max(64),
  path: z.string().min(2).max(300).describe("Where the image goes, in the Website Studio path syntax, for example /home/sections/@sec_ab12/image_url"),
  alt: z.object({ en: z.string().max(200), ar: z.string().max(200) }).strict().describe("Alternative text in English and Arabic (required, plain text, at most 200 characters each)"),
  crop: CropRect.optional().describe("Optional crop rectangle as fractions of the image; the stored image is not changed"),
  purpose: z.enum(PURPOSES).optional(),
  if_revision: z.string().max(32).optional(),
}).strict()
export type AssignInputT = z.infer<typeof AssignInput>

export async function assignToDraft(c: C, o: { actor: any; tenantId: string; changedBy: ChangedBy; approvalId?: string | null }, i: AssignInputT) {
  const web = c.resolve(WEBSITE_MODULE)
  const alt = requireAlt(i.alt)
  const [asset] = await web.listMediaAssets({ id: i.asset_id, tenant_id: o.tenantId }, { take: 1 })
  if (!asset) throw new FouladError("not_found", "Image not found in this business's library")
  const site = await getSite(c, o.tenantId)
  const current = draftRevision(site.draft)
  if (i.if_revision && i.if_revision !== current) throw new FouladError("conflict", "The website draft changed since you read it. Read it again and reapply your change.", { reason: "revision_conflict", current_revision: current })
  const draft = JSON.parse(JSON.stringify(site.draft))
  const slot = resolveImageSlot(draft, i.path)
  const crop: Crop | null = i.crop ?? null
  slot.parent[slot.key] = asset.url
  if (slot.altKey) slot.parent[slot.altKey] = { en: alt.en, ar: alt.ar }
  const patch = { [slot.top]: draft[slot.top] } as Record<string, unknown>
  const assisted = o.actor.type === "api_client" ? "cloud" : "manual"
  // Same validation as every other draft write (content safety, schema, references, library-only images).
  const v = await validateDraft(c, o.tenantId, { patch, if_revision: current, assisted_by: assisted as any }, {})
  if (!v.valid) throw new FouladError("invalid_input", "The website change did not pass validation", { reason: "draft_validation_failed", issues: v.issues })
  // A crop is a copy of the image (its own library row and files), made after the original passed validation; the original is never changed.
  const target = crop ? await deriveCrop(c, o.tenantId, o.actor, asset, crop) : asset
  const finalPatch = JSON.parse(JSON.stringify(v.normalized_patch)) as Record<string, any>
  const placed = resolveImageSlot({ [slot.top]: finalPatch[slot.top] }, i.path)
  placed.parent[placed.key] = target.url
  const selected = { ...asset, tags: withSelected(asset.tags) }
  // The selection is recorded first (so the write guard sees a selected image) and undone if the write fails.
  const before = { tags: asset.tags ?? [], alt: asset.alt ?? null }
  await web.updateMediaAssets({ id: asset.id, tags: selected.tags, alt: { ...(asset.alt ?? {}), ...alt } })
  try {
    const r = await updateDraft(c, o.tenantId, finalPatch, undefined, current, { ...o.changedBy, ...(o.actor.type === "api_client" ? { assisted_by: "cloud" as any } : {}) })
    await audit(c, o.actor, o.tenantId, "media.assign_to_draft.selection", "write",
      { asset_id: asset.id, path: i.path, crop: crop ? cropToString(crop) : null, purpose: i.purpose ?? null },
      { selected_by: `${o.actor.type}:${o.actor.id}`, approval_id: o.approvalId ?? null, alt_en: alt.en, alt_ar: alt.ar, draft_revision: r.revision })
    return { assigned: true, asset_id: asset.id, placed_asset_id: target.id, path: i.path, url: placed.parent[placed.key], crop, alt, draft_revision: r.revision, warnings: r.warnings, published: false }
  } catch (e) {
    await web.updateMediaAssets({ id: asset.id, tags: before.tags, alt: before.alt })
    throw e
  }
}
