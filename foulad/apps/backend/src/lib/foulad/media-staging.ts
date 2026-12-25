import { z } from "zod"
import { FouladError } from "./errors"

/**
 * Candidate artwork vs assigned artwork (docs/media-artwork.md), kept on the existing media asset row (no new column):
 * - source "assistant_upload": the image came from an AI assistant's authorised upload link. It is a CANDIDATE: visible
 *   in the library, never placed on the website until a person selects it (media.assign_to_draft, or an approval of an
 *   assistant's assignment request). Selecting adds the reserved tag "sedra:selected".
 * - purpose and crop hint are reserved tags too ("sedra:purpose=hero", "sedra:crop=x,y,w,h"). Tags that start with
 *   "sedra:" are written only by this code; media.update, media.import_url and uploads strip them from client input,
 *   so a client can never forge a selection.
 * - Created-by is the existing uploaded_by column.
 * - A crop is never applied to the stored image. Assigning with a crop makes a COPY with its own library row (tags
 *   "sedra:derived=<original id>", "sedra:crop=x,y,w,h"; its own files, in the same <hash>-o / -w480/960/1600 layout), so
 *   the existing responsive-image path (storefront image-sizes.ts) serves the crop with no renderer change and the
 *   original stays untouched and reusable.
 */
export const RESERVED = "sedra:"
export const PURPOSES = ["hero", "banner", "campaign", "category", "seasonal", "background", "illustration", "product", "other"] as const
export type Purpose = (typeof PURPOSES)[number]

const CROP_RE = /^(0|1|0\.\d{1,4}),(0|1|0\.\d{1,4}),(0|1|0\.\d{1,4}),(0|1|0\.\d{1,4})$/
/** A crop rectangle as fractions of the image (origin top left). Non-destructive: the stored image is never altered. */
export const CropRect = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0.02).max(1), h: z.number().min(0.02).max(1) }).strict()
  .refine((r) => r.x + r.w <= 1.0001 && r.y + r.h <= 1.0001, "The crop must stay inside the image")
export type Crop = z.infer<typeof CropRect>
const f4 = (n: number) => String(Math.round(n * 10000) / 10000)
export const cropToString = (c: Crop) => [c.x, c.y, c.w, c.h].map(f4).join(",")
export function cropFromString(s: string | null | undefined): Crop | null {
  if (!s || !CROP_RE.test(s)) return null
  const [x, y, w, h] = s.split(",").map(Number)
  return { x, y, w, h }
}
/** User-supplied tags: reserved ones are dropped, the rest trimmed and de-duplicated. */
export const cleanTags = (tags?: string[] | null) => [...new Set((tags ?? []).map((t) => String(t).trim()).filter((t) => t && !t.toLowerCase().startsWith(RESERVED)))]
export const assertNoReservedTags = (tags?: string[]) => { if ((tags ?? []).some((t) => String(t).trim().toLowerCase().startsWith(RESERVED))) throw new FouladError("invalid_input", `Tags starting with "${RESERVED}" are reserved`, { reason: "reserved_tag" }) }

export function reservedTags(source: string, staging?: { purpose?: string | null; crop?: string | null } | null) {
  const out: string[] = []
  if (source === "assistant_upload") out.push(`${RESERVED}candidate`)
  if (staging?.purpose && (PURPOSES as readonly string[]).includes(staging.purpose)) out.push(`${RESERVED}purpose=${staging.purpose}`)
  if (staging?.crop && CROP_RE.test(staging.crop)) out.push(`${RESERVED}crop=${staging.crop}`)
  return out
}

const tagValue = (tags: string[], key: string) => tags.find((t) => t.startsWith(`${RESERVED}${key}=`))?.slice(RESERVED.length + key.length + 1) ?? null
export const isSelected = (a: any) => ((a?.tags ?? []) as string[]).includes(`${RESERVED}selected`)
/** An assistant-uploaded image nobody has selected yet: it must not appear in website content. */
export const isCandidate = (a: any) => a?.source === "assistant_upload" && !isSelected(a)
export const withSelected = (tags: string[] | null | undefined) => [...new Set([...(tags ?? []), `${RESERVED}selected`])]

export function stagingView(a: any) {
  const tags = (a?.tags ?? []) as string[]
  return {
    state: a?.source === "assistant_upload" ? (isSelected(a) ? "selected" : "candidate") : "library",
    purpose: tagValue(tags, "purpose"),
    crop_hint: cropFromString(tagValue(tags, "crop")),
    derived_from: tagValue(tags, "derived"),
    created_by: a?.uploaded_by ?? null,
  }
}
