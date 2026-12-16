/**
 * Sedra default theme artwork: original, in-house SVG illustrations, one per industry preset. No photographs, no
 * third-party assets, no network. Colours come only from CSS variables set by the theme (`--art-1..3`, derived from
 * the merchant's accent and surface colours in theme-sedra.ts), so the artwork follows the brand colours, the
 * light and dark schemes and any token the merchant changes. Purely decorative: every drawing is aria-hidden.
 */
import type { FC } from "hono/jsx"

export const ART_KINDS = ["retail", "cafe", "beauty", "services", "fashion"] as const
export type ArtKind = (typeof ART_KINDS)[number]
export const isArt = (v: unknown): v is ArtKind => typeof v === "string" && (ART_KINDS as readonly string[]).includes(v)

const Svg: FC<{ kind: ArtKind; children?: any }> = ({ kind, children }) => (
  <svg class={`art-svg art-${kind}`} viewBox="0 0 400 320" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">{children}</svg>
)

/** Retail: a tote and two parcels on a soft sun. */
const Retail = () => (
  <Svg kind="retail">
    <circle class="a3" cx="288" cy="104" r="104" />
    <rect class="a2" x="58" y="178" width="104" height="112" rx="14" />
    <path class="line" d="M58 212h104M110 178v34" />
    <rect class="a2" x="262" y="204" width="84" height="86" rx="12" />
    <path class="line" d="M262 232h84" />
    <path class="a1" d="M150 128h116a10 10 0 0 1 10 10.6l-9 140a12 12 0 0 1-12 11.4H161a12 12 0 0 1-12-11.4l-9-140A10 10 0 0 1 150 128Z" />
    <path class="stroke" d="M180 128v-14a28 28 0 0 1 56 0v14" />
    <path class="paper-line" d="M184 178h48" />
    <path class="floor" d="M30 292h340" />
  </Svg>
)

/** Cafe and food: a cup with steam and scattered beans. */
const Cafe = () => (
  <Svg kind="cafe">
    <circle class="a3" cx="214" cy="150" r="118" />
    <ellipse class="a2" cx="200" cy="262" rx="132" ry="22" />
    <path class="a1" d="M102 140h196v52c0 44-34 80-80 80h-36c-46 0-80-36-80-80Z" />
    <path class="stroke wide" d="M298 160h18a30 30 0 0 1 0 60h-26" />
    <path class="paper-line" d="M126 172h148" />
    <path class="stroke steam" d="M158 106c-14-16 14-26 0-44M204 108c-14-18 14-30 0-52M250 106c-14-16 14-26 0-44" />
    <ellipse class="a2 bean" cx="62" cy="244" rx="15" ry="22" transform="rotate(-28 62 244)" />
    <ellipse class="a2 bean" cx="344" cy="252" rx="13" ry="19" transform="rotate(24 344 252)" />
    <path class="paper-line thin" d="M56 258c8-10 14-26 12-30M340 264c-6-8-10-20-6-28" />
    <path class="floor" d="M30 292h340" />
  </Svg>
)

/** Beauty and salon: arches, a bottle and a leaf. */
const Beauty = () => (
  <Svg kind="beauty">
    <path class="a3" d="M44 292V168a70 70 0 0 1 140 0v124Z" />
    <path class="a2" d="M130 292V118a78 78 0 0 1 156 0v174Z" />
    <path class="a1" d="M236 292V186a56 56 0 0 1 112 0v106Z" />
    <circle class="paper" cx="208" cy="74" r="20" />
    <rect class="paper" x="86" y="196" width="48" height="96" rx="12" />
    <rect class="a1" x="98" y="176" width="24" height="26" rx="6" />
    <path class="stroke" d="M292 292c-10-34-8-62 6-92M298 238c-18-4-30-16-34-32 20 0 32 10 34 32ZM300 214c14-6 24-18 26-34-18 2-28 14-26 34Z" />
    <path class="floor" d="M30 292h340" />
  </Svg>
)

/** Services and appointments: a calendar card with a confirmed slot and a clock. */
const Services = () => (
  <Svg kind="services">
    <circle class="a3" cx="116" cy="112" r="96" />
    <rect class="paper" x="86" y="70" width="228" height="206" rx="22" />
    <path class="a1" d="M86 92a22 22 0 0 1 22-22h184a22 22 0 0 1 22 22v34H86Z" />
    <path class="stroke wide light" d="M140 56v28M260 56v28" />
    <g class="a2">
      <rect x="112" y="150" width="34" height="30" rx="8" /><rect x="156" y="150" width="34" height="30" rx="8" /><rect x="200" y="150" width="34" height="30" rx="8" /><rect x="244" y="150" width="34" height="30" rx="8" />
      <rect x="112" y="194" width="34" height="30" rx="8" /><rect x="244" y="194" width="34" height="30" rx="8" />
      <rect x="112" y="238" width="34" height="24" rx="8" /><rect x="156" y="238" width="34" height="24" rx="8" />
    </g>
    <rect class="a1" x="156" y="194" width="34" height="30" rx="8" />
    <rect class="a1" x="200" y="194" width="34" height="30" rx="8" />
    <path class="check" d="M164 210l8 8 12-14" />
    <circle class="paper ring" cx="318" cy="238" r="44" />
    <path class="stroke wide" d="M318 214v26l16 10" />
    <path class="floor" d="M30 292h340" />
  </Svg>
)

/** Fashion: a hanger, a draped garment and a rail. */
const Fashion = () => (
  <Svg kind="fashion">
    <circle class="a3" cx="206" cy="150" r="124" />
    <path class="stroke wide rail" d="M30 60h340" />
    <path class="stroke wide" d="M200 60v-8a12 12 0 1 1 12 12" />
    <path class="stroke wide" d="M200 64v14l-118 56a14 14 0 0 0 6 26h224a14 14 0 0 0 6-26l-118-56" />
    <path class="a1" d="M128 170h144l22 118a8 8 0 0 1-8 10H114a8 8 0 0 1-8-10Z" />
    <path class="paper-line" d="M128 170c18 18 46 26 72 26s54-8 72-26" />
    <path class="a2" d="M300 190h52l8 100h-60Z" />
    <path class="a2" d="M40 210h52l-6 80H46Z" />
    <path class="floor" d="M30 292h340" />
  </Svg>
)

const ARTS: Record<ArtKind, FC> = { retail: Retail, cafe: Cafe, beauty: Beauty, services: Services, fashion: Fashion }

/** The hero illustration for an artwork set (decorative; sized by its container). */
export const Art: FC<{ kind: ArtKind }> = ({ kind }) => {
  const A = ARTS[kind]
  return <div class="art" aria-hidden="true"><A /></div>
}
