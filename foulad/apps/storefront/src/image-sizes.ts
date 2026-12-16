/**
 * Responsive image sources (pure, no imports; unit-tested with node --test).
 * - Media library uploads (<sha>-o.<ext>): WebP sizes 480/960/1600 always exist (made at upload).
 * - Imported catalog photos (media.sedra.one/media/<business>/products/<name>.<png|jpg>): sizes are made by the
 *   backend operator script, so they are offered only when the Worker's CATALOG_IMAGE_SIZES switch is "1". The
 *   original stays the src in every case.
 */
export const IMAGE_WIDTHS = [480, 960, 1600] as const
const LIBRARY = /^(.*)-o\.(png|jpg|webp)$/
const CATALOG = /^(https:\/\/media\.sedra\.one\/media\/[a-z0-9][a-z0-9-]{1,62}\/products\/[A-Za-z0-9_-]{1,120})\.(png|jpe?g)$/i

/**
 * The Sedra theme's default photographs (platform-owned, media.sedra.one/media/platform/sedra-theme/<name>-<m|d>-w<width>.webp):
 * "d" is the wide desktop crop (480, 960, 1600), "m" the portrait mobile crop (480, 960). Every width always exists.
 */
const PLATFORM = /^(https:\/\/media\.sedra\.one\/media\/platform\/sedra-theme\/[a-z0-9-]+-(m|d))-w\d{3,4}\.webp$/
export const isPlatformImage = (src: string) => PLATFORM.test(src)

let catalogSizes = false
/** Set once per request from the Worker environment. */
export function setCatalogImageSizes(on: boolean) { catalogSizes = on }

export function responsiveSrcset(src: string, catalog: boolean = catalogSizes): string | null {
  const pf = PLATFORM.exec(src)
  if (pf) return (pf[2] === "m" ? [480, 960] : IMAGE_WIDTHS).map((w) => `${pf[1]}-w${w}.webp ${w}w`).join(", ")
  const m = LIBRARY.exec(src) ?? (catalog ? CATALOG.exec(src) : null)
  return m ? IMAGE_WIDTHS.map((w) => `${m[1]}-w${w}.webp ${w}w`).join(", ") : null
}

/**
 * `sizes` for a product card, from the CSS that lays the card out (views.tsx BASE_CSS, theme-css.ts). Pure; the numbers
 * are the column widths those rules produce (container 1120px with 16px side padding, so 100vw - 32px on phones).
 *
 * - Default grid: 2 columns on phones (gap 12), 220px+ auto-fill columns beyond that (at most about 300px wide).
 * - Editorial layout (`layout-editorial`): its auto-fill rule (260px minimum, gap 28) is more specific than the phone
 *   rule, so below 580px the grid is ONE column as wide as the page, then 2 columns, then 3 beyond 868px (344px).
 * - Carousel (`.rail`): 220px to 260px columns, not half the screen.
 * - Theme Store collection variants: rail-peek (44% / 30% / 1/4.25 of the rail), dense-grid (2 / 3 / 5 columns, gap 8
 *   / 12) and grid-2 (2 / 4 columns).
 */
export type CardSizesInput = { layout?: string | null; collection?: string | null; rail?: boolean }
export function cardSizes({ layout, collection, rail }: CardSizesInput = {}): string {
  if (collection === "rail-peek" && rail) return "(max-width: 599px) calc(44vw - 14px), (max-width: 760px) calc(30vw - 10px), (max-width: 1120px) calc((100vw - 80px) / 4.25), 245px"
  if (rail) return "(max-width: 760px) 220px, 240px"
  if (collection === "dense-grid") return "(max-width: 599px) calc(50vw - 20px), (max-width: 760px) calc((100vw - 48px) / 3), (max-width: 1120px) calc((100vw - 80px) / 5), 208px"
  if (collection === "grid-2") return "(max-width: 760px) calc(50vw - 22px), (max-width: 1120px) calc((100vw - 92px) / 4), 257px"
  if (layout === "editorial") return "(max-width: 579px) calc(100vw - 32px), (max-width: 867px) calc((100vw - 60px) / 2), (max-width: 1120px) calc((100vw - 88px) / 3), 344px"
  return "(max-width: 760px) calc(50vw - 22px), 300px"
}

/** `sizes` of an overlay hero image: the full width of the page (container up to 1120px). */
export const HERO_SIZES = "(max-width: 1120px) 100vw, 1120px"

/** What a `<link rel=preload as=image>` needs for an image: the same candidates the `<img>` offers. */
export type ImagePreload = { href: string; srcset?: string; sizes?: string }
export function imagePreload(src: string, sizes: string): ImagePreload {
  const srcset = responsiveSrcset(src)
  return srcset ? { href: src, srcset, sizes } : { href: src }
}
