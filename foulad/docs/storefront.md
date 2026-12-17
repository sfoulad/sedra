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
  any POST (those read everything live, tenant included): tenant (30 s fresh), site
  (60 s, never revalidated in the background), categories (120 s), product lists and product by handle (30 s),
  delivery options (60 s), site resolution (60 s). These copies are **not authoritative for whether the site is public**:
  every page render first reads Core's live state (see "Live publication gate" below) and keys the render's reads with its
  live version, so a change of publication, suspension or the commercial lock is a different key (a fresh read) on the
  very next request, not after the window. With the HTML cache on, reads are keyed with the gate's `cache_version` (which includes the live version). The cached delivery list is for
  display only: the checkout POST handlers read delivery options live (`deliveryOptionsLive()`, no cache, no stale
  copy), so an option the business just disabled is refused. After the fresh window a copy
  is served once more while it refreshes in the background (same length again, except the site and the verification
  badge), so catalog content and prices lag by
  at most about 60 s. A small isolate copy sits in front.
- **Stock is always live.** The cached product read asks for no stock fields (`CATALOG_FIELDS`). Availability
  (`inventory_quantity`, `manage_inventory`) is a second, small read with the same filters (`STOCK_FIELDS`), made in
  parallel on every view, never cached and never served stale, and merged in (`withLiveStock`). If it fails, or a
  variant is missing from it, the variant is shown as unavailable: availability is never guessed.
- **Cache key.** SHA-256 of: Store API base URL, path, query (sorted by name), publishable key, shopper host, base
  path (`/<address>`), Core's `cache_version` once known, requested locale (`lang` query or `fos_lang` cookie, else
  `default`) and currency (`default`:
  there is no shopper currency choice today; priced reads carry `region_id`). Stored under
  `https://<shopper host>/__sedra-edge/v1/<hash>`.
- **Core's directives win.** `no-store`, `no-cache`, `max-age=0`, `Set-Cookie` or any status other than 200: not
  stored, nor is a `Vary` on anything but `x-publishable-api-key` (already in the key) or `Origin` (Core's CORS layer
  adds it to every `/store` answer; the Worker never sends an Origin to Core). `max-age`/`s-maxage` can only shorten
  our TTL. `private` keeps the copy in the isolate only, unless Core adds
  the targeted field `Sedra-Edge-Cache-Control` (tenant, site and categories do: `max-age=60`). `EDGE_CACHE=0` turns
  the Cache API off.
- **Stale fallback.** Stale-if-error follows the owner decision of 2026-11-30: **one hour at most, eligible public
  content only** (`STALE_IF_ERROR_S`, `staleIfErrorWindow`, `staleIfErrorRequest` in `edge.ts`). It is an explicit
  allow-list: a rule without `staleIfError` is never served on error.
  - Allow-list (when the Core call fails at the network level, or Core answers 5xx): categories for up to 1 hour after
    the copy's revalidation window; site resolution (address or host to business) for 15 minutes. Nothing else.
  - Never served stale on error: the tenant (checkout and sign-in policy, sandbox flags), the site (campaign overlay),
    the verification badge, product reads (they carry prices; stock is a separate, always-live read), delivery options
    (checkout), and, whatever any rule says, any Core path for carts, checkout, payments, customers, accounts, orders,
    sign-in, shipping, inventory, stock, availability or reservations, or any read whose `fields` ask for inventory,
    stock, availability or reservations.
  - Never for a shopper request with any cookie (the language cookie included; only Cloudflare's own bot cookies
    `__cf_bm`, `cf_clearance`, `_cfuvid` are ignored), an `Authorization` header, a non-GET method, a `preview`,
    `campaign_preview`, `qa` or `cart_id` parameter, or a cart, checkout, payment, account, customer, order, sign-in or
    language-switch path. The Worker's entry point decides this once per request (`obs.staleIfError`, off when unset).
  - Never from a copy of a response marked `private` (isolate-only copies; the shared entry carries `x-sedra-sie`),
    and responses with `Set-Cookie`, `no-store`, `no-cache` or `max-age=0` are never stored at all.
  - A 4xx is never replaced by a stale copy. Known limit: a product unpublished during a Core outage can stay
    not be stored by the HTML cache either; products are never served stale on error. Otherwise the shopper gets the
    error page. A Core failure during address resolution answers the bilingual 503 page with
    `Retry-After: 30`.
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
### Live publication gate (every page render, no flag)

Code: `apps/storefront/src/publication-gate.ts` (middleware), `Store.gate()` in `src/medusa.ts`, and Core's
`apps/backend/src/lib/foulad/storefront-state.ts` with the route `GET /store/sedra/storefront-state`
(`store/foulad/storefront-state/route.ts`; both paths). Owner decisions of 2026-12-16 on PR 365: the Worker's cached site and
tenant reads do not decide whether a site is public; Core's live state does.

**Guarantee.** Every storefront page render (GET or HEAD of a page route, the 404 page and `/sitemap.xml` included) makes
one live read of Core's storefront state before it renders or serves anything, **independently of `HTML_CACHE` and
`EDGE_CACHE`**. So:

- *Unpublishing* (`website.unpublish`) and *suspension* of the business take the storefront offline on the **very next
  request**: the store-offline 503 (`Retry-After`, `no-store`, noindex; `offline.tsx`). No cached tenant, site or stored
  HTML page, and no stale-if-error copy, can override it. (Exceptions by design, below: account, order and payment-return
  pages, and a preview Core accepts.)
- *Unknown* publication state **fails closed**: Core down or slow (2 s limit), any 5xx, 429, 403 (suspended), 404 (an old
  Core without the route), a malformed or incomplete answer, an unknown state, a missing `live_version`: the store-offline
  503 (`Retry-After: 60`), never stale content.
- A *commercial lock* (verification suspended, revoked, expired, not verified, or the enforcement policy) blocks checkout
  and commercial transactions but **does not take the public site offline**: a locked business renders a normal page.
  The lock is **not in the gate's answer** (it is public and the Worker has no use for it); a change of the lock only
  changes `live_version`, so every cached read is keyed afresh. What enforces it is Core, server-side, on the native
  Medusa Store API routes the publishable key reaches (`commercialCartGuard`: cart completion, payment-session creation),
  on bookings, devices and the app and MCP order channels: `commercialState` is read live, **including the enforcement
  policy (no memo: the next request sees a policy change on every Core process)**.
- *Suspension* is enforced by Core, not only by the Worker: a business whose `tenant.status` is not exactly `active` has
  `commercialState` answer `can_transact: false` with reason `business_suspended`, on every channel, whatever its
  verification says (a suspended business with a verified row cannot complete a cart or create a payment session with
  its publishable key). Fails closed: any other status value is refused too. Every other Store API read of a suspended
  business is already a 403 (`storeTenant`). Checked in code: suspending a business (`POST /admin/tenants/:id`, and the QA clean-up in `onboarding/qa.ts`) only sets
  `tenant.status`; it does not revoke the publishable key or unlink the sales channel, so no other layer stopped the
  native Medusa checkout routes before this change, and `commercialState` (through `commercialCartGuard`, which also covers
  the sandbox, test-checkout and booking-deposit paths) is the layer that does.
- *Paid-cart exemption at completion (owner decision, PR 365):* a cart whose own payment collection already holds a
  `captured` payment session, or one `authorized` on an online gateway (Tap, BENEFIT, CrediMax, sandbox), may still complete
  into an order after the business is suspended or commercially locked, so a redirect-gateway shopper who paid and returns
  later is never charged without an order. `authorized` on the offline provider (`pp_offline_sedra`) or `pp_system_default`
  is not money (nothing was charged) and never exempts a cart; a session with no provider id fails closed. It is the same
  rule as website unpublish (`allowPaid`, one shared definition `hasPaidSession`, so unpublish got the same restriction)
  and applies to the completion step only: `POST /store/carts/:id/complete` (`commercialCartGuard`, including the
  test-checkout path) and the completion hook `assertCartMayComplete` (payment webhooks, server-side completions). Cart
  creation, line items, payment-session creation and any new payment stay refused for a suspended or locked business, and
  an unpaid cart (no payment, `pending`, `requires_more`, `error`, offline or system-default `authorized`) is still a 403.
  The exemption is tenant-scoped (the collection is the cart's own and the cart must belong to a business through its
  sales channel) and skips only the suspension and lock checks: price, stock and delivery eligibility are still validated live.
- *Marketplace carts (by design):* a paid marketplace cart skips the whole commercial check at `/complete`, including the
  suspended or locked vendors whose products are in it (the check that normally covers every business in the cart,
  `tenantsOfCart`, is not reached). The shopper paid, so the order is created; the vendor's share is handled by payouts and
  the marketplace operator. An unpaid marketplace cart is still refused when any business in it is suspended or locked.
- *Replay of a completed cart:* a retry or redirect replay of `/complete` for a cart that already became an order reaches
  Medusa's normal completed-cart response (the existing order) instead of a 403 `business_suspended`, during suspension and
  lock too. Only a completed cart with an order link passes (`completedCartHasOrder`, the one definition used by the HTTP
  guard and by the `completeCartWorkflow` validate hook, which checks it before any store-online or commercial check); an
  open cart or a completed cart without an order is judged as before, so this never creates an order.
- Prices, stock and checkout eligibility stay live: the gate adds to, and does not replace, the live stock read, the
  checkout POST handlers' live delivery read and Core's own checks on every cart and checkout call.
- `never_published` (owner decision N5, 2026-12-16): the public site still renders with every read live (there is no published site to hide), but the **storefront takes no public orders**. Core refuses, server-side and fail closed, in the same commercial gate as suspension and lock (`assertCartStoreOnline` in `website-availability.ts`: cart completion and payment-session creation in `commercialCartGuard`, the `completeCartWorkflow` validate hook through `assertCartMayComplete`, so payment webhooks and server-side completions too; and `assertWebsiteTakingOrders` on `POST /store/sedra/booking/bookings`). The answer is the generic locked-business 403 (`business_not_commercially_active`, "This business is not accepting orders, payments or reservations yet."), the same message and code as a lock or suspension: no publication, verification or billing state is disclosed, and `GET /store/sedra/storefront-state` is unchanged (`{ state, cache_version, live_version }`). The state is read live from the website row (`published_version` of 0 or no row = never published); a failed read, or any state that is not `live`, is a refusal. **Not affected, by design:** staff-recorded orders and bookings (`orders.create` and the booking engine on the app, API and MCP channels do not go through the public cart gate), vending machine and device carts (`listVendTransactions`, as for unpublish), a marketplace cart (judged by the marketplace operator's own storefront, so an approved, published marketplace listing of a merchant whose own site was never published still sells), and **test businesses** (handle `qa-` or `settings.test_business`: hidden from the public, QA and preview test checkout unchanged). A business that was published once never returns to never published (unpublish keeps `published_version`; rollback needs a published version), so it keeps its own offline refusal (`website_unpublished`). The paid-cart exemption and the completed-cart replay are unchanged: a never-published business cannot start a new payment session, so the only carts they can reach are ones paid before this rule existed, and those still become orders (a shopper is never charged without an order).

**How.** The state is `{ state, cache_version, live_version }` and nothing else: no `can_transact`, no lock reason, no
verification status. `live_version` is an HMAC-SHA256 (32 hex characters) of the live parts (publication, lock, verification
status, business status) under a key derived from the server secret `APP_JWT_SECRET` (else `JWT_SECRET`) with the label
`sedra-storefront-live-version-v1`, so the lock and verification status cannot be recovered from it offline. No new
environment variable: it reuses a secret that is already required. Without either secret and with `NODE_ENV=production` the route fails
closed (503 `unavailable`, reason `storefront_state_unconfigured`); otherwise the repository's development fallback key applies (public, as in the other places that derive keys from these secrets), so a non-production deployment without the secrets has no secrecy for this value; rotating the secret changes every version once (a
cache miss, nothing else). The Worker keys its cached tenant, site, verification, categories, products
and delivery reads with it (with the HTML cache on, with `cache_version`, which includes it), so after any change those
reads are fresh at once while unchanged ones stay cached. The gate answer itself is never cached at the edge or in the
isolate, never served stale on error (no edge rule), carries no signed shopper IP and is read at most once per request
(the per-request memo; nothing is kept across requests). Without `HTML_CACHE=1` the Worker sends `?stamp=0` and Core skips
the catalog stamp and the website URL, so the read is the cheap form.

**Which requests.** Gated: GET and HEAD of page routes (home, products, product, pages, search, cart, checkout, order,
account, sign-in, 404 page, sitemap). Not gated, no Core call at all: `/health`, `/robots.txt`, `/lang/<l>`, file requests
by extension (`.ico .png .jpg .svg .css .js .map .txt .json .woff2` ...: tiny 404) **that no page route can match**, `/_sedra/*`.
A product handle, page slug or order id that ends in such an extension (`/products/foo.json`, `/pages/x.txt`) is a page
render and **is gated**. A request with a method other than GET or HEAD that matches no route (OPTIONS, PUT, ...) is a bare
404 with no render and no Core call. POSTs (cart, checkout, sign-in) are not gated in the Worker: Core enforces on them
the commercial lock and suspension (`commercialState`, above) and website unpublish and never-published (`assertCartStoreOnline`: checkout
and payment sessions of an unpublished or never-published site are refused), and their responses are redirects to gated pages. `/sitemap.xml` is gated because it renders the business's catalog.

**Exceptions to the offline page for an unpublished site** (unchanged behaviour, kept on purpose): `offlineExempt` paths
(account, order status, payment return, language switch), so customers can still follow orders; and a preview or private
QA link, where Core's own site read decides: the draft shows only when Core accepts the token (`mode: "preview"`), any
other answer is the 503. An unreadable gate closes these paths too.

**Cost of the extra Core read.** One gate read per page view (not per asset, not per POST). Before this change a page view
that hit the edge copies cost Core nothing; now Core load is linear in page views. Each read, without the HTML cache, is
unique-key lookups (sales channel to business, business row by primary key, website row by `tenant_id`, verification
row by `tenant_id`, and the enforcement policy table, which is read on every call now that it has no memo) run as two
sequential steps and parallel ones, no stamp; Medusa's publishable-key middleware adds two more statements before the
route. Requests for the same storefront that overlap in one Core process share one computation (single flight,
including the business lookup), so a burst costs fewer statements per call (see the local figures below). Bounds, all failing
closed: 1.5 s computation limit (503 `unavailable`, reason `storefront_state_timeout`), at most 64 concurrent computations
per Core process (503 `unavailable`, reason `storefront_state_busy`; 64 distinct storefronts at once, so normal load never
reaches it), and no per-IP limit (the read is unsigned, so all shoppers share the Worker's address; 429 is never an
expected answer). The Worker adds one serial Core round trip to each page render (Core is near the Worker through Smart
Placement); this latency was not measured. A Core outage now shows the 503 on public pages, where fresh edge copies
used to cover it: that is the fail-closed choice. **Measured locally, not on staging:** see "Gate load, local
measurement" in `performance.md` for the gate's latency and SQL statements per call on one developer machine, and its
staging measurement plan; the staging figures (Core CPU, connection pool use per page view, a shared-IP run) have NOT been
measured.

**No catalog stamp on the tenant read.** `GET /store/sedra/tenant` used to compute the catalog stamp (`cache_version`) on
every read although the Worker never reads `tenant.cache_version` (its keys use the gate's versions) and `HTML_CACHE` is
off. It now computes it only when a caller sends `?stamp=1`; otherwise `cache_version` is `null`. The Worker never sends
it. The stamp is memoised for 10 s per business and Core process, so the saving is at most one stamp computation per business per 10 s per process, not
one per read.

**No per-IP limit on live tenant reads.** `GET /store/sedra/tenant` is no longer limited per shopper IP unless the caller
asks for the stamp (`?stamp=1`, which the Worker never does): shoppers behind one carrier NAT or office address are never
429 at checkout. Without the stamp the read only has a per-publishable-key ceiling of 3000 a minute per Core process, which
no normal store reaches (`TENANT_KEY_LIMIT`). Trade-off: the publishable key is public, so a caller that sends about 50
requests a second with it can make that business's live tenant reads (checkout included) answer 429 on that Core process for
the rest of the minute; this ceiling bounds abuse of the route, it is not a defence against a determined caller (Cloudflare in front of Core is).
The ceiling counts **unsigned** reads only: a request carrying a valid storefront signature of the shopper IP (`storefront_signed`, which needs `SEDRA_STOREFRONT_IP_SECRET`) is exempt, so a flood by anyone holding the public key cannot push the Worker's own live reads into 429 (an unsigned flood still gets 429; a forged signature counts as unsigned).

**Deploy order.** The route exists only in the Core that contains this change. A Worker deployed before Core has it
answers 404 to the gate and takes its storefront offline (fail closed). Deploy Core first, check the route (`GET
/store/sedra/storefront-state` with a publishable key answers 200 `{ "state": ... }`), then the Workers. See the runbook.

### Anonymous HTML cache (AR-03 phase B, development only)

Code: `apps/storefront/src/html-cache.ts` (rules, key, middleware) and
`apps/backend/src/lib/foulad/storefront-cache-version.ts` (Core's version stamp). **Off unless `HTML_CACHE=1`**;
`EDGE_CACHE=0` also turns it off. `HTML_CACHE` stays unset in production: enabling it is a separate release decision
with its own review.

- **What is cached.** Only anonymous `GET`s of home, product list, product page, website pages (`/pages/<slug>`)
  and the search form (`/search`), each with only its own parameters, each at most once, with checked values: `lang`
  is `en` or `ar`; `sort` is `newest`, `price_low` or `price_high`; `category` is a `pcat_` id; `variant` is a
  `variant_` id. The query string must also be in canonical form (parameters sorted by name, standard encoding, no
  stray `&` or `=`, no percent-encoded names); any other spelling is served uncached, so it cannot create extra keys.
  The request must carry no `Authorization` header and no cookie except a valid `fos_lang` and
  Cloudflare's bot cookies (`__cf_bm`, `cf_clearance`, `_cfuvid`). Any `fos_*` or `sedra_*` cookie (cart, customer,
  preview, recent searches, last order) or any unknown cookie bypasses the cache. The rendered response must be a 200
  `text/html` without `Set-Cookie` (tested end to end through the middleware with a page that sets one).
- **Never cached.** Account, sign-in, cart, checkout, payment return, order status, language switch, search results
  (`q`), previews, sitemap and robots, anything with tracking, `error` or unknown parameters, and every other route:
  they are not on the allow-list.
- **Key.** SHA-256 of scheme, host, port, base path (`/<address>`), path, the exact query string, locale, currency,
  build (the deploy's version id from the `CF_VERSION_METADATA` binding, else `RENDERER_VERSION`), the `cache_version`
  of Core's live storefront state (see the publication gate below) and the publishable key, stored at `https://<host>/__sedra-html/v1/<hash>`. Canonical and hreflang
  links are built from the request origin (or the website URL, which is in `cache_version`) and the raw path and
  query, so every input they use is in the key. Nothing is shared across businesses, domains, addresses, schemes,
  ports, locales or deploys.
- **Publication gate.** The live gate above runs first, with or without this cache. A stored page is looked at, served
  or written only if it answered `live` and a `cache_version`; a never published or
  versionless site is rendered as without the cache and never served from or stored in it; an unpublished or unreadable
  one is the store-offline 503 (never stored, never replaced by a stored page, `c.get("storeOffline")`). A
  stale-if-error replacement needs the gate to have passed on that request, so it is never used for an unpublished,
  suspended or unreadable site, nor in place of the store-offline 503. With the cache the gate asks Core for the
  stamp too (no `?stamp=0`), so a hit costs exactly that one live read.
- **Invalidation.** `cache_version` comes from the gate read, not from the edge-cached tenant. It is a hash of the
  stamp (below), the public website URL (primary domain), the publication state and version of the website, an HMAC of the
  live parts (lock, verification status, business status; no plain lock state is exposed), **the last three read live on
  every call** (not memoised, the enforcement policy included). The stamp covers the business record (settings, theme, content, checkout policy), the published website,
  the set of the business's categories and their rows, and, for the **published** products in the storefront's sales
  channels: membership, product, variant, price, stocked-quantity, image, variant-image and option rows, product-category
  links (hashed, so a move between categories counts), deletions (row counts and set hashes) and counts. **Reserved
  quantities are not in it**, so orders never show up as version changes. The Worker keys the page and every Store API
  read made while rendering it with that version. Without a version (an older Core, or a failed stamp) pages are not
  cached. The tenant read's own `cache_version` (stamp and website URL only, only with `?stamp=1`) is not read by the Worker and is
  not used to key HTML.
- **Where the stamp is bumped (traced).** Unpublish and republish (`website.ts`: `unpublished_at` set or cleared with
  `updated_at = now()`), publish and rollback (`published_version`, `published_at`, `updated_at`), a business record
  change including suspension (`updated_at`; a suspended business is refused before the stamp, 403), a verification
  decision, expiry or grace end (not in the stamp: `commercialState` is computed live in the gate), a price, stock level,
  product or category change (stamp SQL). The backend spec `storefront-state.unit.spec.ts` covers each.
- **Cost of the stamp (public endpoint).** Every subquery reads live rows only (`deleted_at is null`), so Medusa's
  partial foreign-key indexes apply. Measured on a local synthetic catalogue (20,000 products across two sales
  channels, with soft-deleted rows): a 10-product business 1.4-1.6 ms wall time (0.7-1.7 ms under EXPLAIN ANALYZE;
  31-34 ms before the live-row filters); a channel of 9,500 published products and 28,500 variants, prices and
  stock levels 14-17 ms wall time (0.33-0.52 s under EXPLAIN ANALYZE, which adds instrumentation overhead). Bounds:
  - memoised per business and sales channels for 10 s in each Core process (LRU, 1,000 entries), single flight;
    a business-record change skips the memo;
  - at most 2 computations at a time per process; when full, the previous value or null (no HTML caching);
  - `statement_timeout` of 1.5 s on the query; on timeout, null;
  - GET /store/sedra/tenant computes the stamp only with `?stamp=1` (the Worker never sends it). Only that stamp read has
    a per-IP limit of 60 a minute (`rate_limited`, 429), counted **only for requests that carry a valid storefront
    signature of the shopper's IP** (`SEDRA_STOREFRONT_IP_SECRET`, source `storefront_signed`; #78) and only while the
    secret is set on Core. The ordinary read (every read the Worker makes, including the live reads on cart, checkout,
    account and order pages and after every POST) has **no per-IP limit**, so shoppers behind one NAT address are never
    429 at checkout; it only has a per-publishable-key ceiling of 3000 a minute per Core process (`TENANT_KEY_LIMIT`).
    Test: `storefront-cache-version.unit.spec.ts` ("N shoppers behind one NAT") and `tenant-route-load.unit.spec.ts`.
  - GET /store/sedra/storefront-state has no per-IP limit (it runs once per page view, see "Live publication gate");
    it is bounded by single flight per business and process, a 1.5 s limit and a per-process cap of 64 (both 503, fail
    closed), and, with the stamp, the stamp's memo, concurrency cap and statement timeout.
- **Core load.** Two additions, both in Core's tenant and state reads. (1) The tenant edge window is 30 s fresh + 30 s
  background refresh (was 60 s + 60 s): a business's tenant is fetched at most 2 times a minute per Worker location and
  key (was 1). A tenant read no longer runs the catalog stamp (only `?stamp=1` does; memoised 10 s per business and
  process, at most 2 at a time, 1.5 s statement timeout; null when it times out); it runs the website URL read. At most
  N x L x 2 tenant reads per minute for N businesses seen from L Worker locations (was N x L).
  (2) One live gate read per page view, with or without `HTML_CACHE` (see "Live publication gate" for its cost and
  bounds); with the HTML cache it also carries the stamp, which stays memoised for 10 s.
- **Freshness.** Pages are fresh for 30 s and are then rendered again: no stale-while-revalidate for HTML. What the
  key does not cover is bounded by the reads' own windows (campaign overlay and verification badge 60 s, delivery
  options 60 s): up to 90 s.
- **Live stock.** A page whose render made the live availability read (`stock`: product list, product page, any page
  with product cards) is never stored (`html_reason: live-stock`): availability is never stale. Today this keeps
  the HTML cache to pages without products (website pages, the search form).
- **Stale-if-error (one hour at most, owner decision 2026-11-30).** If a page fails to render (5xx), the stored page
  replaces the error only when all of these hold; otherwise the shopper gets the error page:
  - the stored copy is less than 1 hour past its fresh window (`HTML_STALE_IF_ERROR_S`; the Cache API keeps
    it no longer);
  - the request has no cookie at all (other than Cloudflare's bot cookies; the language cookie excludes it), no
    `Authorization`, and is not a cart, checkout, payment, account, customer or order path;
  - the page was stored with the stale-if-error mark (`x-sedra-sie: 1`). It gets the mark only when every Core read
    made to render it is itself allowed to be served stale on error (`staleEligibleCall`, derived from the edge
    rules: today categories and site resolution). Every page reads the tenant, which is never served stale, so
    **no page carries the mark today and HTML stale-if-error is inert.** The mechanism is in place, tested, and
    follows the edge rules if they change. Whether public pages (which embed the checkout policy from the tenant)
    should ever be served stale is an open owner decision.
  - Pages that set a cookie or carry `private` / `no-store` are never stored. A page rendered while any Core read
    failed, or from a stale-if-error Core answer, is not stored either, so staleness cannot chain past the hour.
- **Worst-case staleness.**
  - *Publication, suspension, commercial lock:* **next request**, with or without `HTML_CACHE`: the live gate decides, and
    the cached tenant, site and stored pages are keyed by its version or bypassed.
    The only reuse is Core's single flight, which is trailing only (no leading flight): a request that arrives after an
    unpublish or suspension has committed can still share ONE computation that started before the commit and answer with
    its pre-commit result. That is bounded by one computation (at most the 1.5 s limit, normally milliseconds), never a
    stored answer, and the request after it settles starts a fresh one.
  - *Prices, merchant stock changes, catalog, images, options, categories, website, domain, business settings* (HTML cache
    on): **up to 10 s** (Core's stamp memo; a business-record change skips it), then new keys everywhere, rendered from
    live data. Pages that show prices or stock (home, product list, product page) read live stock and are never stored.
    With the HTML cache off these reads keep their own edge windows (products 30 s + 30 s, categories 120 s + 120 s).
  - *Not in any version:* stock reserved by orders (stock is read live anyway), delivery options, payment methods, the
    verification badge and booking services shown in sections, the campaign overlay: **90 s** with the HTML cache (page
    30 s plus the read's 60 s window); the site read's 60 s and the badge's 60 s without it. None of these decides whether
    the site is public. Checkout always reads delivery options live.
  - During a Core outage: categories and site resolution reads up to 1 hour after their revalidation window (site
    resolution 15 minutes); never prices, stock, the tenant, the site, checkout, payment, customer or personal data. An
    outage that makes the gate unreadable gives the store-offline 503, never a stored or stale page.
- **Headers.** Shoppers always receive `Cache-Control: private, no-store` and `Vary: Cookie` for HTML, so no browser
  or proxy shares a page between people; the Worker's keyed cache is the only shared layer. `Server-Timing` has
  `html;desc="hit|miss|stale|stale-if-error|bypass"` (debug requests only, like all Server-Timing); the log line has `html` and `html_reason`.
- **Placement caveat.** `wrangler.jsonc` sets Smart Placement (near the API), so the Cache API used is the one where
  the Worker runs. A hit avoids Core and rendering, but not the shopper-to-placement hop. Hits at the shopper's own
  edge would need the lookup in the front `sedra-site` Worker or a placement change. Owner decision (2026-11-30):
  benchmark Smart Placement before enabling it; see [storefront-placement-benchmark.md](storefront-placement-benchmark.md).
- **Cost.** None in Cloudflare (Cache API reads and writes are not billed); the stamp above in Core.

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
