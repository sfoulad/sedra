# Storefront and theme architecture

- **One codebase, one deployment per brand** (`apps/storefront`, Hono SSR on Cloudflare
  Workers). The deployment's publishable key selects the tenant; **identity, theme
  tokens, content and default locale come from the tenant record**
  (`GET /store/sedra/tenant`). A new brand needs no code change.
- **Design tokens:** `primary, accent, background, surface, text, muted`, radius,
  Latin and Arabic font, layout (`grid` | `editorial`), logo text per locale.
  Dark mode is derived and brand-tinted.
- **Bilingual:** English and Arabic (`dir="rtl"`, logical CSS, Arabic fonts, `ar-BH`
  digits), language switch, `hreflang` alternates. Product and category Arabic texts
  are stored as `metadata.title_ar` / `name_ar`.
- **Commerce:** catalog, product page, search, category filter, price sort, cart,
  tenant-only promo codes, checkout (address → shipping options → sandbox payment),
  customer registration/login, brand-scoped order history. Before the contact and address form, checkout
  reads the cart's authentication policy (`GET /store/sedra/carts/{id}/checkout-policy`) and, when sign-in is
  required (by the business, or by the strictest seller in a marketplace cart) or unavailable, shows the reason
  in English or Arabic instead of the forms ([ADR 0016](adr/0016-checkout-authentication-policy.md)).
- **SEO:** server-rendered HTML, canonical URLs, JSON-LD `Product`/`Store`, sitemap,
  robots (cart/checkout/account disallowed), Open Graph.
- **Accessibility:** semantic landmarks, skip link, labels on every field, focus
  styles, alt text, sufficient contrast tokens.
- **Security:** no client JavaScript at all (`script-src 'none'`), HttpOnly cookies,
  Origin-checked POSTs, `no-store` HTML.
- **Caching:** HTML is never shared-cached (it can contain cart and customer state).
  Public Store API reads are cached at the edge (see "Edge caching, resilience and
  measurement" below); carts, customers, orders and previews are never cached.
- **Replaceable:** any frontend (Next.js, Astro, native apps) can use the same Store
  API and Foulad store routes; nothing in the backend depends on this storefront.

Demo brands: **Foulad Store** (navy and gold, grid, English default) and **Midad Store**
(green and terracotta, editorial serif, Arabic default).

## Edge caching, resilience and measurement (AR-03 phase A, AR-12, AR-13)

Code: `apps/storefront/src/edge.ts` (cache, timings), `src/medusa.ts` (Store client), `src/edge-probe.ts` (health probe).

- **Parallel reads.** `context()` reads tenant, site and the shopper's cart together. Reads that do not need the
  tenant start before it: delivery options on the product page, categories on the product list and search, payment
  methods on checkout. A per-request memo shares one read between callers
  (the cart is fetched once per page) and is cleared by any write.
- **Edge cache (Workers Cache API, per data centre, no new binding, no cost).** Only these public GET reads, and never
  with a customer token or a `preview`/`cart_id` parameter, and never on cart, checkout, account or order pages or
  any POST (those read everything live, tenant included): tenant and site (60 s fresh), categories (120 s), product
  lists and product by handle (30 s), delivery options (60 s), site resolution (60 s). The cached delivery list is for
  display only: the checkout POST handlers read delivery options live (`deliveryOptionsLive()`, no cache, no stale
  copy), so an option the business just disabled is refused. After the fresh window a copy
  is served once more while it refreshes in the background (same length again), so catalog content and prices lag by
  at most about 60 s. A small isolate copy sits in front.
- **Stock is always live.** The cached product read asks for no stock fields (`CATALOG_FIELDS`). Availability
  (`inventory_quantity`, `manage_inventory`) is a second, small read with the same filters (`STOCK_FIELDS`), made in
  parallel on every view, never cached and never served stale, and merged in (`withLiveStock`). If it fails, or a
  variant is missing from it, the variant is shown as unavailable: availability is never guessed.
- **Cache key.** SHA-256 of: Store API base URL, path, query (sorted by name), publishable key, shopper host, base
  path (`/<address>`), requested locale (`lang` query or `fos_lang` cookie, else `default`) and currency (`default`:
  there is no shopper currency choice today; priced reads carry `region_id`). Stored under
  `https://<shopper host>/__sedra-edge/v1/<hash>`.
- **Core's directives win.** `no-store`, `no-cache`, `max-age=0`, `Set-Cookie` or any status other than 200: not
  stored, nor is a `Vary` on anything but `x-publishable-api-key` (already in the key) or `Origin` (Core's CORS layer
  adds it to every `/store` answer; the Worker never sends an Origin to Core). `max-age`/`s-maxage` can only shorten
  our TTL. `private` keeps the copy in the isolate only, unless Core adds
  the targeted field `Sedra-Edge-Cache-Control` (tenant, site and categories do: `max-age=60`). `EDGE_CACHE=0` turns
  the Cache API off.
- **Stale fallback.** When a cached public read fails (network error) or Core answers 5xx, the last copy is served for at
  most 1 hour (`stale-if-error`, owner rule; `STALE_IF_ERROR_S`); site resolution (address or host to business) only
  for 15 minutes. The tenant (it carries the checkout and sign-in policy and the sandbox flags) is never served on
  error. A 4xx is never replaced by a stale copy. Known limit: a product unpublished during a Core outage can stay
  listed for up to that hour (it cannot be bought: stock is live and checkout needs Core).
  Personalised reads never fall back. A Core failure during address resolution answers the bilingual 503 page with
  `Retry-After: 30`. Store API calls have no time limit of their own yet.
- **Server-Timing (debug only).** Sent only when the request carries `x-sedra-debug: <EDGE_HEALTH_TOKEN>`, and never
  on cart, checkout, account or order pages. Format: `core-<call>;dur=<ms>;desc="hit|miss|stale|stale-if-error|bypass"` per Core call, then
  `cache;desc="miss|stale|hit|none"` (miss if any call missed, else stale if any answer was stale), `core;dur=`
  (slowest call) and `total;dur=`.
- **Logs (Workers Observability).** One JSON line per request, `msg: "storefront.request"`: method, host, base,
  route shape (`/products/:p`, no handles or queries), status, ms, `colo`, `country`, Core call count and time, cache
  hits/misses/stale, and per-call name, ms, cache and status. No cookies, tokens, emails or query strings. Example
  query: filter `msg = storefront.request`, group by `colo` (BAH, DXB, RUH, ...), p50/p95 of `ms`.
- **After deploy, check `cache_hit` per host.** The Cache API is a no-op on `workers.dev`, and its behaviour on custom
  domains and on `sedra.one/<address>` (reached through a service binding) should be confirmed from the logs:
  `cache_hit` should be above zero on repeated views of the same page in one colo.
- **Not done: phase B (anonymous HTML at the edge)** needs owner approval. It would add HTML cache hits at the
  shopper's edge (no Core call and no render), but needs path locales (cookie-driven language), a `catalog_version`
  in Core for invalidation, and `Set-Cookie` stripping.

### Images and mobile LCP (D14)

Targets (phones, Lighthouse lab, median of 3): LCP at most 2.5 s on the home page, the product list and a product page, CLS at
most 0.1, TBT at most 200 ms. Before this change the public Foulad Store measured about 3.1 s LCP (CLS and TBT 0); the
causes were a lazy-loaded LCP image, a render-blocking Google Fonts stylesheet (0.8 to 1 s) and an uncached HTML document.

- **Catalog photo sizes are made automatically.** `subscribers/catalog-image-sizes.ts` (product.created and
  product.updated) and the hourly job `foulad-catalog-image-repair` (`jobs/catalog-image-repair.ts`) call the same
  `lib/foulad/catalog-images.ts` as the operator script and write the missing `-w480|960|1600.webp` next to the
  original (derived keys only, never an original). The job looks at products changed in the last 48 hours every hour and
  at the whole catalog at 03:xx UTC; one run checks at most 600 images. Both do nothing without `MEDIA_INGEST_URL` and
  `MEDIA_INGEST_TOKEN`, and stop with `CATALOG_IMAGES_AUTO=0`. The media Worker still serves the original for a size
  that is not there yet, so a new product never shows a broken image. Check with `tools/e2e/catalog-images-acceptance.mjs`.
- **First-screen images load at once.** The first product card of the home page (default home or a section list), the
  product list and a carousel is `loading="eager"` with `fetchpriority="high"`, the second is eager, the rest stay lazy.
  The first image-bearing section among the first three (hero, image banner, split, products) is the lead.
- **Overlay heroes are real images.** A hero image behind its text was a CSS background (no srcset, found late). It is now
  an `<img class="hero-bg">` with the 480/960/1600 sources, `sizes` for the page width, eager and high priority, and a
  `<link rel="preload" as="image" imagesrcset imagesizes>` in the head. A hero with a section background colour keeps the
  old CSS background (the colour covered the image there before too).
- **Card `sizes` match the CSS.** `cardSizes()` in `image-sizes.ts` follows the column widths: 2 phone columns in the
  default grid, ONE page-wide column below 580 px in the editorial layout (its `auto-fill` rule outranks the phone rule),
  220 to 260 px columns in a carousel, and each Theme Store collection variant (rail-peek, dense-grid, grid-2).
- **Fonts do not block rendering.** With `INLINE_FONTS=1` (set on all four environments) the Worker reads Google's
  stylesheet itself (`font-css.ts`: edge-cached 6 hours, an expired copy is served while it refreshes, 0.8 s limit on a
  first request), keeps the `@font-face` rules re-built from validated fields (known family, numeric weight, unicode
  range, `fonts.gstatic.com` woff2 URL; nothing copied as text), inlines them with `font-display: swap` and preloads the
  shopper's language's regular face. The files still come from `fonts.gstatic.com`: the CSP is unchanged. When the rules
  are not available, the page links the stylesheet as before. Turn off by removing the variable.
- **The edge cache of Core reads now works.** Core's compression layer adds `Vary: accept-encoding` to every large body,
  and the Worker used to refuse any `Vary` other than the key and `Origin`, so the tenant, site, categories, product lists
  and delivery options were never stored. `accept-encoding` is accepted (`varyAllowed` in `edge.ts`); TTLs and keys are as
  documented above. A site answer is stored only when published (a preview or an offline state reads live). Check after
  deploy: `cache_hit` in the request logs is above zero for `tenant`, `site`, `categories` and `products` on repeat views.
- **HTML cache: not part of this change.** Phase B (anonymous HTML at the edge, parked PRs #75 and #94) needs its
  independent review and a release decision, so documents stay `private, no-store`. If the post-deploy measurement
  misses 2.5 s on a page type, that is the next lever.
- **No JavaScript** was added (ADR 0006), and the CSP is the same string.

### Edge health probe (B2, inert until configured)

A cron trigger can run `runEdgeProbe` to measure public storefront and API endpoints from the Cloudflare edge (4 s
timeout, degraded above 2.5 s, down on 5xx/timeout: the same thresholds as Core's platform health). It records the
serving colo (from `cf-ray`) and keeps the latest result plus 60 runs in KV. The cron runs in whatever data centre
Cloudflare schedules it in, which is not necessarily in the Gulf: use it for availability and relative latency, and use
the request logs (`colo`) for shoppers' latency. Core or the admin reads them from
`GET /_sedra/edge-health` with `Authorization: Bearer <EDGE_HEALTH_TOKEN>`; the endpoint is 404 until configured.

To enable (owner confirmation first; see the commented block in `wrangler.jsonc`): create a KV namespace, bind it as
`EDGE_HEALTH` on one environment (the `sites` worker), set `EDGE_PROBE = "1"`, add a cron no more often than every
5 minutes (`*/5 * * * *`, the documented default; the line stays commented out until then) and the secret
`EDGE_HEALTH_TOKEN`. At 5 minutes that is 288 runs a day: 288 KV writes a day (one per run), within the Workers Free
plan's 1,000 KV writes a day; each run makes 7 outbound probes (2,016 subrequests a day), of which the 5 storefront
and website targets are themselves Worker requests (1,440 a day, inside the Free plan's 100,000 requests a day).
Core reading the endpoint is a separate, later change.

## Free default website address (sedra.one/&lt;address&gt;)

Owner decision (2026-11-29): subdomains are for Sedra services (api, media, market, developers, ...), paths are for merchants.

- Every business gets `https://sedra.one/<address>` automatically when it is provisioned (existing businesses were backfilled by `migration-scripts/assign-website-addresses.ts`). The default address is the handle without hyphens (`foulad-store` -> `fouladstore`), then the handle, then `handle-2`...
- Addresses are unique (`foulad_website.address`, unique index). Rules: 3 to 40 characters, `a-z`, `0-9` and single hyphens; names in `RESERVED_ADDRESSES` (lib/foulad/website-address.ts), names starting with `sedra` or `qa-` are refused. Owners change it with `POST /sedra/app/businesses/{t}/website/address`; up to five previous addresses keep redirecting (301).
- The Sedra Marketplace keeps `market.sedra.one` and has no path address. Test businesses have addresses but are never served.
- Routing: the `sedra-site` worker (sedra.one) forwards any first path segment that is not a Sedra page to the `sedra-sites` storefront worker through a service binding (no extra hosting). The storefront resolves the address (`/sedra/sites/resolve?address=`), strips the prefix, renders, and puts the prefix back on links, form actions, redirects and cookie paths.
- HTTPS comes from the existing sedra.one certificate; no DNS records per merchant.
- Custom domains (Cloudflare for SaaS, self-service, automatic verification and SSL): see `docs/cloudflare-custom-domains.md`. The Worker serves a custom host only when Core says it is active and the answer is for that host (`src/host-routing.ts`).
- Canonical URL: the primary active custom domain, else the address URL (`website_url` on `/store/sedra/tenant`). Older hosts such as foulad.sedra.one keep working and point their canonical tags there.
- Isolation on the shared origin: storefront pages run no JavaScript (CSP `script-src 'none'`), merchant content is always escaped (no raw HTML), cookies are HttpOnly and scoped to `/<address>`. Never allow merchant-supplied scripts or raw HTML on sedra.one; a merchant that needs that must use a custom domain.

## Published website rendering

The storefront renders the website the business publishes from the app (`/store/sedra/site`): home sections (hero, text, image_banner, faq, contact/locations, product_collection, booking_cta), pages at `/pages/{slug}`, header and footer navigation, social links, contact details, logo, favicon and SEO (title, description, Open Graph image). `?preview=<token>` shows the draft for one browser session (noindex, banner). Product pages offer variant choice, a gallery and one JSON-LD offer per variant. Unpublished websites fall back to the default layout.


### Theme manifests and contrast

Theme choice is governed by [ADR 0020](adr/0020-single-sedra-theme.md): the Sedra theme is the single theme for new websites and the themes below are retired for choosing (kept for websites already on them). This section describes how manifests render, not which theme to pick.

- Themes are repo manifests (`apps/backend/src/lib/foulad/themes/manifests/<id>/<version>.json`). The site resolver layers the manifest, then the merchant's configuration, then a campaign overlay slot (`resolveSite`, backend; `resolveRender`, storefront).
- Variants are body classes (`tsv v-<slot>-<value>`) styled in `src/theme-css.ts`. There is no per-theme code. Legacy themes use `classic` for every slot and get no classes.
  - Essential: minimal header with the search row, no hero, compact 2-column grid, category chips, inline facts.
  - Editorial: centred serif header, a 4:5 image hero at most 52vh on phones, a peeking product rail, a category rail, a facts list.
  - Market: sticky search header, category chips, a dense grid (2/3/5 columns).
- Colours come from the render-time contrast tokens (`themeTokens` in `views.tsx`); the variant CSS uses those tokens only. `test/theme-golden.test.mjs` pins the seven legacy themes byte for byte; `test/theme-store.test.mjs` covers the new themes.

## Campaign overlay (D5, `SEDRA_CAMPAIGNS`)

`site.campaign` from `GET /store/sedra/site` (the resolver's overlay slot) is rendered by `src/campaign.tsx`, home page
only, and only while now is inside `[starts_at, ends_at)` (re-checked at render time because the site response is
cached for up to 60 s):
- slot `top`: the campaign announcement replaces the site announcement bar;
- accent: `--accent` is overridden only when white or near-black text reaches 4.5:1 (`--cmp-on` is that text colour,
  also used by badges, accent buttons and accent sections);
- slot `after_hero`: right after the first section when it is the hero (otherwise first), a compact banner (at most
  140 px tall at 375 px; image only from media.sedra.one; link only to /products or /categories) and up to 8
  featured products (the merchant's pick, a category, or the newest; sold-out products are never featured).

Without a live campaign nothing is rendered and no CSS is added. `?campaign_preview=<token>` (from
`campaigns/{id}/preview-token`) sets a one-hour `fos_cpreview` cookie and shows that campaign whatever its dates.
When the preview link no longer brings back a campaign (expired, cancelled or wrong), the cookie is cleared at once
and the store renders normally. The site read (`/store/sedra/site`) is cached at the edge for at most 60 s and is
never revalidated in the background or served stale on error, so a cancelled or ended campaign disappears within
about a minute; `campaign_preview` reads are never cached.

## Storefront experience (D16)

- **Phone menu:** `<details class="menu mob">` in the header (no script); the desktop `nav.desk` is unchanged. Primary targets are at least 44 px; `test/browser/d16-mobile.test.mjs` measures 10 page types x 2 languages on an iPhone 13 and a Pixel 7 (`CHROME_PATH=/usr/bin/google-chrome npm run test:browser`).
- **Named states:** `EmptyState` in `views.tsx` is the one markup for a state with a heading, a sentence and a recovery action (`aria-labelledby`, h1 on a page of its own, h2 inside a page that has one). The fourteen states, their statuses and EN/AR goldens are in `test/unit/d16-nav-states.test.mjs` and `test/golden/state-*.html`.
- **Private pages:** cart, checkout, account and order pages answer `X-Robots-Tag: noindex` and carry the robots meta; robots.txt also disallows them.
- **Related rail and sold-out order (criterion 8):** `relatedProducts()` in `index.tsx` (same first category, in stock first, four at most, hidden when nothing is orderable). `product_collection` sections, the default home and `/products` read up to 48 products and apply `inStockFirst` before cutting; a section with `product_ids` is the merchant's explicit order.
- **Price and tax clarity (criterion 6):** `Totals` takes `shippingPending` (no shipping method on the cart yet: "Calculated next"). `priceBasis()` and `shippingChosen()` in `totals.ts`; the statement comes only from `tenant.vat_registered` and `tenant.charges_vat` and is absent when either is missing.
- **Search and discovery (criterion 1):** `Store.search()` calls Core's `/store/sedra/search` for ids (older Core: Medusa's `q`), `search()` reads Core's pages of 200 ids up to 480 (the page says "Showing the first 480 results" when more matched), `productsByIds()` reads price and live stock in chunks of 48, `listing.ts` sorts the whole result, filters in-stock and cuts pages of 24. Larger catalogs than 480 matches are cut; revisit when a store needs it.
- **Metadata (criterion 2):** `seo.ts` (canonical and language variants), `jsonld.ts` (Product, BreadcrumbList, no null fields), `Layout` (og and Twitter tags, generated description, derived favicon), `/sitemap.xml` (categories, pages, products, alternates).
- **Arabic and RTL (criterion 7):** `numeralsStore` (AsyncLocalStorage) holds the request's digit system; `num`, `money`, `dateText` and `yearText` in `i18n.ts` read it and `context()` sets it from `tenant.numerals`. The visual checklist is `test/browser/d16-rtl.test.mjs` (10 Arabic page types on an iPhone 13; screenshots with `SHOT_DIR`).
- **Evidence runs (criterion 3):** `node test/evidence/run-axe.mjs <dir>` and `node test/evidence/run-lighthouse.mjs <dir> [runs]` with `CHROME_PATH` set; `test/evidence/local-store.mjs` serves the real Worker bundle over HTTP with the fixture backend (60 products, no external requests).
