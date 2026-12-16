# Sedra default theme: visual evidence

Screenshots of the real storefront Worker (with the real optimised default photographs from `apps/media/platform/sedra-theme/`) (offline fixture backend, the Sedra preset bundled from Core) rendered in Chromium.
Viewports: mobile 390 x 844 (device scale 2) and desktop 1440 x 900. English and Arabic (RTL). `reducedMotion: reduce`.

Regenerate: `cd apps/storefront && CHROME_PATH=<chromium> node test/evidence/sedra-shots.mjs <out-dir> [preset ...]`
(web fonts Inter and IBM Plex Sans Arabic are fetched once through curl when the network allows it).

Files are named `<preset>-<page>-<viewport>-<lang>.jpg` (full page) and `...-first-screen.jpg` (the first screen as a shopper
sees it, with the fixed bars where they really are; in the full-page images the tab bar appears mid-image, a capture artifact).

- `retail-*`: home, list, product, cart, empty-cart, no-results, empty-category, on mobile and desktop, EN and AR.
- `cafe-*`, `beauty-*`, `services-*`, `fashion-*`: the home page of each industry preset (mobile EN and AR, desktop EN).

PREVIEW ONLY: store names, product names, prices and product pictures are fictional fixtures
(`apps/storefront/test/fixtures/sedra-preview.mjs`). They are never saved to a draft or published. The hero and banner photographs are the theme's own defaults (15 free CC0 photographs, see LICENSES.md); the in-house SVG artwork shows when a hero has no image, and as product and empty-state placeholders.
