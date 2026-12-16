# Storefront recovery, group B5: assessment and recommended split

Status: **dated historical assessment (written 2026-11-30), reconciled with `foulad/main` on 2026-12-16.** Nothing in this
group has been ported. Written 2026-11-30 by Sedra-Core (cloud) from
`wip/main-checkout-2026-11-30` (`f838a06ad8`, base `d4d8deaf32`). The triage is in
[handoff/wip-recovery-2026-11-30.md](handoff/wip-recovery-2026-11-30.md), section 4.1, on branch
`docs/wip-recovery-2026-11-30`. The other groups were ported as separate draft PRs: B3 #34, B4 #37, B1 #39, B2 #40
and B6 #41 (all merged on 2026-11-30).

## 0. What changed since 2026-11-30

The assessment below is kept as written. Where it differs from this section, this section is current.

- **Customer sign-in (corrects section 3, "Firebase phone sign-in page").** The recommendation "keep phone in the native
  app and email on the web" no longer holds. The owner made phone sign-in a supported shopper method
  ([ADR 0018](adr/0018-shopper-phone-otp.md)) and then decided that a mobile number with a one-time code is the primary
  customer sign-in, with Sign in with Apple and Google, and that customer email codes, email and password, and guest
  checkout are retired ([ADR 0019](adr/0019-customer-authentication-v2.md), owner decisions 2026-12-02, active once
  `SEDRA_CUSTOMER_AUTH_V2=1`). A storefront phone sign-in page exists at `/account/signin/phone`
  (`apps/storefront/src/phone-signin.ts`). The B5 version (`/account/phone`, Firebase Authentication on the page) was not
  ported; the page on main uses reCAPTCHA Enterprise and Firebase App Check only, and Core sends the SMS.
- **ADR 0006 (section 2.1).** ADR 0006 is still accepted and unchanged. Every storefront page keeps `script-src 'none'`
  except the phone sign-in page and its code-entry page, which carry a nonce-based policy (`phone-signin.ts`, tests in
  `test/phone-signin.test.mjs`). `/s.js` was not added.
- **Multi-domain (section 2.2).** `feat/multi-domain-storefronts` and `docs/multi-domain-storefronts.md` are not on main.
  What is on main is hostname routing and merchant custom domains on Cloudflare for SaaS
  ([cloudflare-custom-domains.md](cloudflare-custom-domains.md), `apps/storefront/src/host-routing.ts`); merchants no
  longer get `name.sedra.one` subdomains. Canonical URLs come from the business's website URL (`seo.ts`). The per-network
  membership registry mentioned in section 2.2 was not found on main, so the sitemap-index and `website.ts` ordering
  remarks apply only if that design is revived.
- **Already covered by later work (D16).** Search, pagination, a related-products rail, page metadata, Product and
  BreadcrumbList structured data, and per-store `robots.txt` and `sitemap.xml` are on main.
- **Not found on main when checked:** `/policies`, `/contact`, `SiteConfig.policies`, `branding.color_scheme`,
  `/feeds/google.xml`, `/feeds/products.json`, `/llms.txt`, the sedra.one sitemap index and `/sedra/sites/directory`.
  They stay open recommendations below, subject to the owner decisions recorded in
  [decisions/OWNER-DECISIONS-2026-11-30.md](decisions/OWNER-DECISIONS-2026-11-30.md) (SF1 to SF8; that record is
  historical, see its banner on PR #35).

## 1. What is in B5

12 files, about 556 added and 108 removed lines, measured against the WIP base.

| Part | Files | What it does | Client JavaScript |
| --- | --- | --- | --- |
| Store policies page | `storefront/index.tsx` (`/policies`), `backend lib/foulad/website.ts` (`policies` in `SiteConfig`) | Merchant text for shipping, returns, privacy and terms, plus live delivery options and payment facts. Linked from product pages and the footer | none |
| Contact page | `storefront/index.tsx` (`/contact`) | WhatsApp, phone, email and address from the website's `contact` block | none |
| Catalog browsing | `storefront/index.tsx`, `views.tsx` | Sort (newest, price low and high), "in stock" filter, stock-aware product cards and stock line, search suggestions with `<datalist>`, recent searches and recently viewed products (cookies `fos_recent` and `fos_rv`), related products, Product and WebSite JSON-LD | none (all server-rendered, cookies are HttpOnly) |
| Add-to-cart enhancement | `storefront/index.tsx` (`/s.js`, `ENHANCE_JS`, `<script src="/s.js" defer>`), `views.tsx` (`data-add`, `data-cart-count`, toast), `address.ts` (prefix `script[src]`) | Intercepts the add-to-cart form, posts it with `fetch`, updates the cart badge, shows a toast; Web Share button | **yes**: CSP changes from `script-src 'none'` to `'self'` on every storefront page |
| Colour scheme | `website.ts` (`branding.color_scheme`: light, auto, dark), `views.tsx` (CSS variables, `prefers-color-scheme`) | Dark or automatic colours | none (CSS only) |
| Product feeds | `storefront/src/feeds.ts`, routes `/feeds/google.xml` and `/feeds/products.json` | Google Merchant Center RSS feed and an Agentic Commerce Protocol-style JSON feed built from public Store API data | none |
| `llms.txt` | `storefront/index.tsx` (`/llms.txt`) | Plain summary of the store for AI assistants: name, description, links to policies, feed and sitemap | none |
| sedra.one sitemap index | `apps/site/src/index.ts` (`/sitemap.xml`, `/sitemap-pages.xml`, robots `Sitemap:` line), backend `GET /sedra/sites/directory` (plus `/foulad` path) | Sitemap index of Sedra's own pages plus every published, active, non-test merchant site on a sedra.one address | none |
| Phone sign-in page | `storefront/account.tsx` (`/account/phone`, `/account/phone.js`, its own CSP), backend `customer/auth/providers` (`phone_web`: Firebase web config) | Firebase Authentication phone codes with invisible reCAPTCHA; Sedra then issues its own session | **yes**: third-party scripts from `www.gstatic.com`, `www.google.com`, `apis.google.com`, `www.recaptcha.net`, frames from `*.firebaseapp.com` |
| AI catalog output | `backend capabilities/catalog.ts` | `title_ar` and `description_ar` (from product metadata) in catalog list and get output; clearer `catalog.products.get` description | n/a (backend) |

## 2. Conflicts

### 2.1 ADR 0006 (Hono SSR, no client JavaScript)

ADR 0006 is accepted: server-rendered HTML with plain forms, which "allows `script-src 'none'`". Main's
storefront still sends `script-src 'none'`. `apps/storefront/src/address.ts` documents it, and the
multi-domain design (`docs/multi-domain-storefronts.md`, "Shared-origin safety") relies on it. All merchant
stores share the `sedra.one` origin under `/<address>`, so the no-script rule is a tenant-isolation control, not
only a performance choice.

Two B5 parts break it:

1. **`/s.js`** turns `script-src` into `'self'` on every page. On the shared `sedra.one` origin, any script
   served from that origin then runs on every store. Today the code only adds a first-party file, but it removes
   the defence-in-depth that makes HTML-injection bugs in merchant content non-exploitable. The feature itself
   (add to cart without leaving the page, the cart badge, the share sheet) is an enhancement: the form already
   works without it.
2. **The Firebase phone page** loads Google's SDK and reCAPTCHA from third-party hosts. It is scoped to one page
   with its own CSP, but that page sits under the shared origin's `/account` and handles sign-in. It also needs
   the Firebase setup that is still open (the test phone number, real SMS, authorized domains), and it exposes
   `phone_web`, the Firebase web API key (a public identifier, restricted by authorized domains).

### 2.2 `feat/multi-domain-storefronts` (`c736547b25`, awaiting QA)

- **`lib/foulad/website.ts`.** Both change it: multi-domain changes reservation and domain logic (`RESERVED`,
  `addDomain`); B5 adds `branding.color_scheme` and `policies` to `SiteConfig`. The hunks are in different places,
  so a textual merge is likely clean. It is still the same file in the same release window, so B5 lands **after**
  multi-domain and is rebased onto it.
- **Sitemap index.** Multi-domain plans `https://<platform-domain>/sitemap.xml` as a per-network index built from
  memberships, with only self-canonical memberships listed (mirror memberships and secondary domains are
  excluded). B5's sedra.one index reads `foulad_website.address` through `/sedra/sites/directory` and hard-codes
  `api.sedra.one` and `sedra.one`. It would list addresses that multi-domain will mark as non-canonical, and it
  has to be redone per network. Multi-domain also reserves the path `directory` (and `feed`, `sitemaps`) for
  network pages. That is no clash with the backend route `/sedra/sites/directory`, but the names should be
  agreed.
- **Canonical URLs and feeds.** B5's feeds and `llms.txt` use `ctx.origin`. Under multi-domain, mirror
  memberships must point at the primary canonical URL, so feed `link` values should use `website_url`
  (canonical), not the request origin.
- **`address.ts`.** B5 adds `script[src]` prefixing. Multi-domain changes the address cache keys in the same
  file (`host|slug`).

### 2.3 Other cautions

- `feeds/products.json` publishes `inventory_quantity` (exact stock per variant). Merchants may not want that
  public. Default it off or publish only `in_stock` / `out_of_stock`.
- The ACP feed claims field names from OpenAI's Agentic Commerce Protocol. Keep `enable_checkout: false` and say
  "not enabled", as the WIP does, until there is a real integration and owner approval.
- `llms.txt` must stay merchant-facing only: no internal routes, contracts or engineering rules (owner rule).
- The WIP's `/policies` delivery line shows "Free" when `amount` is not positive. Use the same truthful rule
  as B4 (`lib/foulad/website-claims.ts`): an unpriced option is never "free".

## 3. Recommended split

### Safe without client JavaScript (no ADR change); port after multi-domain lands

| Branch | Contents | Conditions |
| --- | --- | --- |
| `feat/storefront-policies-contact` | `SiteConfig.policies` (additive), `/policies`, `/contact`, footer and product-page links | Rebase onto multi-domain's `website.ts`; truthful delivery wording (B4 rule); Sedra-Apple notice (new website fields) |
| `feat/storefront-browse` | Sort, in-stock filter, stock-aware cards, `<datalist>` suggestions, recent searches and recently viewed (HttpOnly cookies), related products, JSON-LD | Keep `script-src 'none'`; storefront tests |
| `feat/storefront-color-scheme` | `branding.color_scheme` (CSS only) | Additive schema field; Sedra-Apple notice |
| `feat/storefront-feeds` | `/feeds/google.xml`, `/feeds/products.json`, `/llms.txt` | Canonical links from `website_url`; no exact stock by default; merchant-facing text only; ties into the App Store "Google Merchant Center" entry |
| `feat/catalog-arabic-fields` | `title_ar` and `description_ar` in catalog capability output | Additive; can land at any time (backend only) |
| `feat/platform-sitemap-index` | sedra.one sitemap index and `/sedra/sites/directory` | **Redesign on top of multi-domain's membership registry** (per network, canonical only, no hard-coded hosts), not a port of the WIP |

### Needs an ADR change (owner decision); do not port until decided

| Part | Options |
| --- | --- |
| `/s.js` add-to-cart enhancement | (a) Drop it (the plain form already works). (b) A new ADR allowing one first-party, hash-pinned script (`script-src 'sha256-…'`) with no merchant-controlled input, reviewed by QA for the shared origin. Recommendation: (a) for now. |
| Firebase phone sign-in page | **Superseded (see section 0).** Written 2026-11-30: (a) keep phone sign-in in the native app and email on the web; (b) a sign-in page with third-party scripts, preferably on a separate origin. Since then phone is the primary customer sign-in and customer email is retired (ADR 0018, ADR 0019), and a phone sign-in page with its own nonce-based CSP is on main. |

The owner decision is item 7 in section 9 of the recovery note. B5 code stays in the WIP branch, kept as an archive,
until these branches are ported or rejected.
