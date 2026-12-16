import { usableAsBackground } from "./contrast"

/**
 * The layered site resolver. What a storefront renders is resolved in this order:
 *   1. the theme manifest (repo data, theme_id@theme_version, immutable);
 *   2. the merchant's SiteConfig (the draft or published column, never modified here);
 *   3. the active campaign overlay (its own record; owned by the Commerce Calendar deliverable).
 *
 * The overlay is a separate layer by construction: resolveSite never writes to the draft, the published config or
 * the versions, so a campaign that expires or is cancelled leaves the merchant's customisations exactly as they were.
 */

/** The store route's site payload (publicSite in website.ts). */
export type PublicSite = {
  mode: "preview" | "published" | "unpublished"
  version?: number
  published_at?: Date | string | null
  theme: { id: string; version: number; layout: "grid" | "editorial"; [k: string]: unknown }
  config: any
  [k: string]: unknown
}

type Loc = { en?: string; ar?: string }
/** What a campaign may change: the accent colour (only when contrast passes) and content at two fixed slots. */
export type CampaignOverlay = {
  accent?: string | null
  /** Slot "top": the announcement bar. */
  announcement?: Loc | null
  /** Slot "after_hero": a compact banner, then the featured products. */
  banner?: { title: Loc; subtitle?: Loc; image_url?: string; cta?: { label: Loc; href: string } } | null
  featured?: { title?: Loc; product_ids?: string[] } | null
}
export const OVERLAY_SLOTS = ["top", "after_hero"] as const

/** An overlay record as the campaigns module stores it (only the fields the resolver reads). */
export type SiteOverlay = { id: string; state: string; starts_at: Date | string; ends_at: Date | string; overlay: CampaignOverlay }

/** Read-time window check: the overlay shows only while scheduled or active and now is inside [starts_at, ends_at). */
export function overlayIsLive(o: SiteOverlay, now: Date = new Date()) {
  if (o.state !== "scheduled" && o.state !== "active") return false
  const t = now.getTime()
  return new Date(o.starts_at).getTime() <= t && t < new Date(o.ends_at).getTime()
}

/** The overlay as rendered: an accent that fails contrast is dropped (the theme's accent stays). */
export function safeOverlay(o: CampaignOverlay): CampaignOverlay {
  const { accent, ...rest } = o
  return accent && usableAsBackground(accent) ? { ...rest, accent } : rest
}

/**
 * Resolves the site a storefront renders. `overlay` is the slot for the active campaign:
 * - null: no campaign layer; the payload is returned unchanged (byte-identical to the pre-resolver response);
 * - a record: the payload gains `campaign` (the record while it is live, else null).
 */
export function resolveSite<T extends PublicSite>(base: T, overlay: SiteOverlay | null, now: Date = new Date()): T & { campaign?: { id: string; overlay: CampaignOverlay; starts_at: string; ends_at: string } | null } {
  if (overlay === null) return base
  const live = overlayIsLive(overlay, now)
  return { ...base, campaign: live ? { id: overlay.id, overlay: safeOverlay(overlay.overlay ?? {}), starts_at: new Date(overlay.starts_at).toISOString(), ends_at: new Date(overlay.ends_at).toISOString() } : null }
}
