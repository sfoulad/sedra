import { FouladError } from "./errors"
/**
 * storefront.content.update compatibility: maps its fields onto the website DRAFT (never the live tenant content), so
 * the draft's validation, contrast checks and publication approval apply. Pure.
 */
type Loc = { en?: string; ar?: string }
export type StorefrontContentInput = { announcement?: Loc; hero_title?: Loc; hero_subtitle?: Loc; seo_description?: Loc; theme_tokens?: Record<string, string> }

export function storefrontContentPatch(draft: any, i: StorefrontContentInput): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  if (i.announcement !== undefined) patch.announcement = i.announcement
  if (i.seo_description !== undefined) patch.seo = { ...(draft?.seo ?? {}), description: i.seo_description }
  if (i.theme_tokens && Object.keys(i.theme_tokens).length) patch.branding = { ...(draft?.branding ?? {}), colors: { ...(draft?.branding?.colors ?? {}), ...i.theme_tokens } }
  if (i.hero_title !== undefined || i.hero_subtitle !== undefined) {
    const sections: any[] = JSON.parse(JSON.stringify(draft?.home?.sections ?? []))
    const idx = sections.findIndex((s) => s?.type === "hero")
    if (idx >= 0) {
      if (i.hero_title !== undefined) sections[idx].title = i.hero_title
      if (i.hero_subtitle !== undefined) sections[idx].subtitle = i.hero_subtitle
    } else if (i.hero_title !== undefined) sections.unshift({ type: "hero", title: i.hero_title, ...(i.hero_subtitle !== undefined ? { subtitle: i.hero_subtitle } : {}) })
    else throw new FouladError("invalid_input", "The website has no hero section; give hero_title to add one")
    patch.home = { ...(draft?.home ?? {}), sections }
  }
  return patch
}

/** The draft in the shape storefront.content.get returns. */
export function contentView(draft: any) {
  const hero = (draft?.home?.sections ?? []).find((s: any) => s?.type === "hero")
  return { announcement: draft?.announcement ?? null, hero_title: hero?.title ?? null, hero_subtitle: hero?.subtitle ?? null, seo_description: draft?.seo?.description ?? null }
}
