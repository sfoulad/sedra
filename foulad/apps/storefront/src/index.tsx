import { Hono } from "hono"
import type { Context } from "hono"
import type { FC } from "hono/jsx"
import { getCookie, setCookie, deleteCookie } from "hono/cookie"
import { secureHeaders } from "hono/secure-headers"
import { Store, StoreApiError, resolveSite, type Env, type KeyHints } from "./medusa"
import { Obs, isPrivatePage, routeOf, staleIfErrorRequest } from "./edge"
import { CLIENT_HEADERS, htmlCache } from "./html-cache"
import { gateOf, publicationGate } from "./publication-gate"
import { readEdgeHealth, runEdgeProbe, sameSecret } from "./edge-probe"
import { handleAddress } from "./address"
import { t, loc, money, num, fmt, asciiDigits, numeralsOf, numeralsStore, type Locale } from "./i18n"
import { EmptyState, Layout, ProductCard, cardLead, Totals, fontPlan, inStockFirst, isSoldOut, variantPrice, variantStock, type Ctx } from "./views"
import { loadFontFaces, preloadFonts, renderFontFaces } from "./font-css"
import { collectionsOf, ComingSoon, ContactActions, contactOf, heroPreload, localizedName, OrderingSoon, Pic, Sections, tx } from "./site"
import { resolveRender } from "./theme"
import { CampaignSlot, SectionsWithCampaign, campaignPreviewCookieStale, featuredQuery, inStock, liveCampaign, type Campaign } from "./campaign"
import { setCatalogImageSizes } from "./image-sizes"
import { storeAccountRoutes, addressLine, HUB } from "./account"
import { customerAuthV2 } from "./sign-in-methods"
import { cookieMaxAge, isV2Token, rollSession, supersededBySignOut, SIGNED_OUT_COOKIE } from "./session"
import { revokeSessionsBestEffort, setsSessionCookie, STORE_SESSION_COOKIES, waitUntilOf } from "./sign-out"
import { SIGNIN_CSS, SignInPanel, v2Text } from "./signin-ui"
import { raw } from "hono/html"
import { reconfirmCookie, reconfirmNotice, RECONFIRM_REASONS } from "./reconfirm"
import { safeLocalPath } from "./safe-path"
import { checkoutNotice } from "./checkout-notice"
import { OfflinePage, offlineExempt, storeName, type Unavailable } from "./offline"
import { cartTotalsNote, priceBasis, shippingChosen, vatStale } from "./totals"
import { applyUnavailable, pageOf, parsePage, parseSort, sortListing, unavailablePolicy } from "./listing"
import { descendantIds } from "./nav"
import { alternates, clip, defaultLocaleOf, publicPath, variantUrl } from "./seo"
import { keyForHost } from "./host-routing"
import { breadcrumbJsonLd, compact, productJsonLd } from "./jsonld"

type C = Context<{ Bindings: Env }>
/**
 * Hosts a checkout form post may be redirected to. Chrome applies form-action to the redirect that follows a form post,
 * so without these the 303 to a gateway's hosted page is blocked. The API host serves the CrediMax pay page; BENEFIT's
 * hosts are from its merchant kit. Tap's host is added only once a live Tap payment confirms it (live payments are off).
 */
const GATEWAY_FORM_HOSTS = ["https://www.test.benefit-gateway.bh", "https://www.benefit-gateway.bh"]
const app = new Hono<{ Bindings: Env }>()

const COOKIE = { httpOnly: true, secure: true, sameSite: "Lax" as const, path: "/" }

// Multi-business sites worker: pick the business from the hostname (verified domains only).
const hostCache = new Map<string, { at: number; key: string | null }>()
app.use("*", async (c, next) => {
  if (c.env.HOST_ROUTING !== "1" || c.env.BASE_PATH) return next()
  const host = new URL(c.req.url).hostname.toLowerCase()
  let hit = hostCache.get(host)
  if (!hit || Date.now() - hit.at > 60_000) {
    const j: any = await resolveSite(c.env, { host }, { host, base: "", locale: "default", currency: "default" })
    hit = { at: Date.now(), key: keyForHost(host, j) }
    if (hostCache.size > 1000) hostCache.clear()
    hostCache.set(host, hit)
  }
  if (!hit.key) return c.text("This website is not connected to Sedra.", 404, { "cache-control": "no-store" })
  c.env = { ...c.env, PUBLISHABLE_KEY: hit.key }
  return next()
})

/** Private pages stay out of search results (D16, sedra-storefront-seo): X-Robots-Tag here, and the meta tag in the layout. */
app.use("*", async (c, next) => {
  await next()
  if (/^\/(cart|checkout|account|order)(\/|$)/.test(c.req.path)) c.res.headers.set("x-robots-tag", "noindex")
})
app.use("*", secureHeaders({ xFrameOptions: "DENY", referrerPolicy: "strict-origin-when-cross-origin", contentSecurityPolicy: { defaultSrc: ["'self'"], imgSrc: ["'self'", "https:", "data:"], styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"], fontSrc: ["https://fonts.gstatic.com"], scriptSrc: ["'none'"], formAction: ["'self'", (c: any) => new URL(c.env.MEDUSA_URL).origin, ...GATEWAY_FORM_HOSTS], frameAncestors: ["'none'"], baseUri: ["'self'"] } }))

// CSRF: state-changing requests must come from our own origin (plus SameSite=Lax cookies).
app.use("*", async (c, next) => {
  if (c.req.method === "POST") {
    const origin = c.req.header("origin")
    if (origin && origin !== new URL(c.req.url).origin) return c.text("Cross-site request blocked", 403)
  }
  await next()
  // Pages may include cart/customer state: never cache HTML at any shared cache.
  if (!c.res.headers.has("cache-control")) c.res.headers.set("cache-control", CLIENT_HEADERS["cache-control"])
  // Pages differ by cookie (language, cart, account): no cache downstream may share one shopper's page with another.
  if ((c.res.headers.get("content-type") ?? "").includes("text/html")) c.res.headers.append("vary", CLIENT_HEADERS.vary)
})

// A session Core rejected (401 to a call that carried the shopper's token: signed out on another device, store or domain, or expired) ends
// here: cookies and cart dropped, the visitor is signed out from now on. This is how a store on a custom domain, which no sign-out can reach
// by cookie, learns of a sign-out elsewhere on its next authenticated call. A sign-in that sets a new session in this same response is kept.
app.use("*", async (c, next) => {
  await next()
  const rejected = stores.get(c)?.sessionRejected
  if (!rejected || setsSessionCookie(c.res.headers)) return
  // The token always goes. The cart cookie goes only when Core says the session was revoked (a sign-out): plain expiry or an unknown token
  // keeps the shopper's cart.
  for (const name of STORE_SESSION_COOKIES) if (name === "fos_ct" || rejected.reason === "session_revoked") deleteCookie(c, name, { path: "/" })
  console.log(JSON.stringify({ msg: "storefront.session_ended", reason: rejected.reason }))
})

// Live publication gate: one live read of Core's storefront state before ANY page is rendered or served, whatever HTML_CACHE
// says (publication-gate.ts). The state of the website could not be established: the store-offline page without business
// details (fail closed).
const failClosed = (c: C) => offlinePage(c, new StoreOffline(requestLocale(c), null, {}), "60")
app.use("*", publicationGate({ store: (c) => storeOf(c), failClosed }))

// Anonymous HTML cache (phase B, development only: HTML_CACHE=1). See html-cache.ts. It runs after the gate and only ever
// serves or stores a page the gate says is live.
app.use("*", htmlCache({
  refetch: (req, env, ctx) => app.fetch(req, env, ctx),
  failClosed,
}))

/** The language of a request before the tenant is known: ?lang, the language cookie, else English. */
function requestLocale(c: C): Locale {
  const q = c.req.query("lang"), k = getCookie(c, "fos_lang")
  return q === "ar" || q === "en" ? q : k === "ar" || k === "en" ? k : "en"
}

/** Inputs that scope public cache keys for this request: host, base path, requested locale and currency. */
function keyHints(c: C): KeyHints {
  const qLang = c.req.query("lang")
  const cLang = getCookie(c, "fos_lang")
  const locale = qLang === "ar" || qLang === "en" ? qLang : cLang === "ar" || cLang === "en" ? cLang : "default"
  // No shopper currency choice exists today (the region, and so the currency, is in the query of priced reads).
  // If one is added, it must be set here so it becomes part of every public cache key.
  return { host: new URL(c.req.url).hostname.toLowerCase(), base: c.env.BASE_PATH ?? "", locale, currency: "default" }
}

/**
 * The store session cookie, unless a central sign-out (sedra_so, sent to every store at sedra.one/<address>) came after its sign-in:
 * then the store session ends here too (cookie and cart cleared), before any use or refresh of the token. Stores on their own domain
 * never receive the marker (browser limit) and keep their session until their own Sign out or expiry.
 */
function storeSessionToken(c: C) {
  const token = getCookie(c, "fos_ct")
  if (!supersededBySignOut(token, getCookie(c, SIGNED_OUT_COOKIE))) return token
  deleteCookie(c, "fos_ct", { path: "/" })
  deleteCookie(c, "fos_cart", { path: "/" })
  return undefined
}

/** One Store client per request, so independent reads can start before context() and share its per-request memo. */
const stores = new WeakMap<object, Store>()
function storeOf(c: C) {
  let s = stores.get(c)
  if (!s) {
    s = new Store(c.env, storeSessionToken(c))
    s.hints = keyHints(c)
    // Cart, checkout, account and order pages, and every POST, read everything live (tenant policy included).
    s.live = c.req.method !== "GET" || isPrivatePage(c.req.path)
    stores.set(c, s)
  }
  return s
}

/**
 * Web font rules inlined in the page (font-css.ts), so no render-blocking stylesheet request: undefined (the page then
 * links Google's stylesheet as before) when the rules are not available in time.
 */
async function inlineFonts(c: C, ctx: Ctx): Promise<Ctx["fontFaces"]> {
  const plan = fontPlan(ctx.render?.theme, ctx.render?.headingArabic)
  if (!plan.url) return undefined
  let waitUntil: ((p: Promise<unknown>) => void) | undefined
  try { const ex = c.executionCtx; waitUntil = ex?.waitUntil?.bind(ex) } catch { /* no execution context (tests) */ }
  const faces = await loadFontFaces(plan.url, new Set(plan.names), { cache: (globalThis as any).caches?.default, waitUntil })
  if (!faces?.length) return undefined
  return { css: renderFontFaces(faces), preload: preloadFonts(faces, { locale: ctx.locale, latin: plan.latin, arabic: plan.arabic }) }
}

async function context(c: C) {
  const store = storeOf(c)
  // Session (D15): 30 days rolling, 90 at most. Only v2 tokens roll; earlier tokens and the flag-off cookie are left alone.
  let sessionToken = storeSessionToken(c)
  if (sessionToken && isV2Token(sessionToken)) {
    const kept = await rollSession(sessionToken, () => store.refreshToken())
    if (kept === null) { deleteCookie(c, "fos_ct", { path: "/" }); sessionToken = undefined }
    else if (kept !== sessionToken) setCookie(c, "fos_ct", kept, { ...COOKIE, maxAge: cookieMaxAge(kept) })
  }
  // Preview links (?preview=<token>) from the Sedra app show the unpublished draft for this browser session.
  const qPreview = c.req.query("preview")
  if (qPreview && /^[A-Za-z0-9_-]{10,200}$/.test(qPreview)) setCookie(c, "fos_preview", qPreview, { ...COOKIE, maxAge: 60 * 60 })
  // A private QA link (address.ts sets QA_LINK for the one test business it opened) rides as the preview: Core shows the published site, else the draft.
  const previewToken = qPreview ?? getCookie(c, "fos_preview") ?? c.env.QA_LINK
  // Campaign preview links (?campaign_preview=<token>) show one campaign's overlay, whatever its dates, for an hour.
  const qCampaign = c.req.query("campaign_preview")
  if (qCampaign && /^cp_[A-Za-z0-9_-]{10,200}$/.test(qCampaign)) setCookie(c, "fos_cpreview", qCampaign, { ...COOKIE, maxAge: 60 * 60 })
  const campaignToken = (qCampaign && /^cp_[A-Za-z0-9_-]{10,200}$/.test(qCampaign) ? qCampaign : undefined) ?? getCookie(c, "fos_cpreview")
  // Tenant, site and the shopper's cart are independent: one round trip instead of two.
  const cartId = getCookie(c, "fos_cart")
  const CART_FAILED = Symbol("cart")
  const [tenant, site, cart, verification, navCategories] = await Promise.all([store.tenant(), store.site(previewToken, campaignToken), cartId ? store.cart(cartId).catch(() => CART_FAILED) : null, store.verification(), store.categories().catch(() => [] as any[])])
  // The merchant's digit system for every number and date of this request (i18n.ts).
  const numerals = numeralsStore.getStore()
  if (numerals) numerals.mode = numeralsOf(tenant)
  const qLang = c.req.query("lang")
  const locale: Locale = (qLang === "ar" || qLang === "en" ? qLang : (getCookie(c, "fos_lang") as Locale)) || tenant.default_locale || "en"
  // A preview link that no longer shows a campaign (expired, cancelled, wrong) is forgotten at once.
  if (campaignPreviewCookieStale(campaignToken, site)) deleteCookie(c, "fos_cpreview", { path: "/" })
  let cartCount = 0
  if (cart === CART_FAILED) deleteCookie(c, "fos_cart", { path: "/" })
  else if (cart) cartCount = ((cart as any).items ?? []).reduce((s: number, i: any) => s + Number(i.quantity), 0)
  const url = new URL(c.req.url)
  const ctx: Ctx = { tenant, locale, t: t(locale), path: publicPath(url), cartCount, loggedIn: !!sessionToken && !store.sessionRejected, origin: siteOrigin(c, tenant), site: site?.config ?? null, preview: site?.mode === "preview", verification, navCategories: Array.isArray(navCategories) ? navCategories : [], business: site?.business ?? null, render: resolveRender(tenant, site), ...(campaignToken && site?.campaign ? { campaignPreview: true } : {}) }
  if (url.searchParams.get("added") === "1") ctx.added = true
  // Website taken offline by the business (website.unpublish): every public page is the closed page (offline.tsx).
  if (site?.published_state === "unpublished" && !offlineExempt(c.req.path)) throw new StoreOffline(locale, tenant, (site as any).unavailable ?? {})
  // The live gate (publication-gate.ts) is the authority: unpublished there, and no preview Core accepted for this request.
  if (gateOf(c)?.state === "unpublished" && site?.mode !== "preview" && !offlineExempt(c.req.path)) throw new StoreOffline(locale, tenant, (site as any)?.unavailable ?? {})
  if (c.env.INLINE_FONTS === "1") ctx.fontFaces = await inlineFonts(c, ctx)
  return { store, ctx }
}

/** Thrown by context() while the store's website is offline; answered by offlinePage in onError. */
class StoreOffline extends Error {
  constructor(public locale: Locale, public tenant: any, public u: Unavailable) { super("store_offline") }
}
/** 503 + Retry-After (temporary: search engines keep the store's pages), never cached, noindex. See offline.tsx. */
const offlinePage = (c: C, e: StoreOffline, retryAfter = "3600") => {
  // Internal signal for the HTML cache: this response is never replaced by a stored page.
  (c as any).set("storeOffline", true)
  return c.html(<OfflinePage locale={e.locale} name={storeName(e.locale, e.u, e.tenant)} u={e.u} />, 503, { "retry-after": retryAfter, "cache-control": "no-store" })
}

/** Canonical public base for links in SEO tags and the sitemap: the business's website URL, else where we are served. */
function siteOrigin(c: C, tenant: any) {
  return String(tenant?.website_url ?? new URL(c.req.url).origin + (c.env.BASE_PATH ?? "")).replace(/\/$/, "")
}

/**
 * Sandbox (test) payment methods are offered on test businesses only. A real business never takes a sandbox payment,
 * not even in a preview session: the backend leaves sandbox methods out of its payment-provider list and refuses a
 * sandbox payment session on its carts (sandbox_not_available_for_real_business), so this is the matching UX.
 */
const sandboxCheckout = (ctx: Ctx) => ctx.tenant.is_test_business === true

/**
 * Whether this store can take an order at all (SFX-01), from the same GET /store/sedra/payment-providers answer the
 * checkout uses: an enabled offline method, a live gateway account, or the sandbox on a test business (#100: a real
 * business never gets sandbox methods, so a sandbox-only real business cannot take orders). When it cannot, no buy, cart
 * or checkout control is offered and no personal data is collected. Fails closed: an unreadable list means no ordering.
 */
async function canTakeOrders(store: Store, ctx: Ctx, started?: Promise<[any[], any[]]>) {
  const [gateways, offline] = await (started ?? Promise.all([store.paymentProviders(), store.offlineMethods()]))
  if (offline.length > 0) return true
  if (gateways.some((p) => p.provider !== "sedra_sandbox" && p.mode === "live")) return true
  return sandboxCheckout(ctx)
}

/** Product cards get the quick Add-to-cart button: Sedra theme only, and only where the store can take an order (fails closed). */
async function withQuickAdd(store: Store, ctx: Ctx, canOrder?: boolean) {
  if (ctx.render?.design !== "sedra") return
  ctx.quickAdd = canOrder ?? (await canTakeOrders(store, ctx).catch(() => false))
}

async function ensureCart(c: C, store: Store, regionId: string) {
  const id = getCookie(c, "fos_cart")
  if (id) {
    try {
      return await store.cart(id)
    } catch {}
  }
  const cart = await store.createCart(regionId)
  setCookie(c, "fos_cart", cart.id, { ...COOKIE, maxAge: 60 * 60 * 24 * 14 })
  return cart
}

const HEART = <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 20s-7-4.35-7-10a4 4 0 0 1 7-2.65A4 4 0 0 1 19 10c0 5.65-7 10-7 10Z" /></svg>

/** Branded, bilingual error page inside the store layout (SFX-15): what happened, a search box and two ways back. */
const errorPage = (c: C, ctx: Ctx, msg: string, status = 500) => {
  const title = status === 404 ? ctx.t.err_404 : status === 503 ? ctx.t.err_503 : ctx.t.err_500
  if (status === 503) c.header("retry-after", "30")
  return c.html(
    <Layout ctx={ctx} title={`${title} · ${localizedName(ctx)}`} noindex>
      <section class="error-page" aria-labelledby="err-h">
        <h1 id="err-h">{title}</h1>
        <p class="lead">{msg}</p>
        <form action="/products" method="get" role="search" class="row">
          <label class="sr" for="eq">{ctx.t.search}</label>
          <input id="eq" name="q" type="search" placeholder={ctx.t.search_placeholder} />
          <button class="btn" type="submit">{ctx.t.search_btn}</button>
        </form>
        <div class="row"><a class="btn ghost" href="/">{ctx.t.home}</a><a class="btn ghost" href="/products">{ctx.t.see_all}</a></div>
      </section>
    </Layout>,
    status as any,
  )
}

/** Error codes travel in the query string (`?error=stock`); the text shown always comes from the dictionary. */
const ERRORS = { generic: "error_generic", payment: "error_payment", closed: "checkout_closed", mismatch: "error_offline_mismatch", address: "enter_address", promo: "error_promo", pending: "error_pending", stock: "error_stock", details: "error_details", unavailable: "error_unavailable", changed: "error_total_changed" } as const
type ErrorCode = keyof typeof ERRORS
const errorText = (ctx: Ctx, code?: string | null) => (code ? ctx.t[ERRORS[(Object.hasOwn(ERRORS, code) ? code : "generic") as ErrorCode]] : null)
/** Maps a Store API failure to a code; Core's own message is never shown to shoppers. */
const codeOf = (e: unknown, fallback: ErrorCode = "generic"): ErrorCode => {
  if (!(e instanceof StoreApiError)) return fallback
  if (e.status === 503) return "unavailable"
  return /inventory|stock|quantity|insufficient/i.test(e.message) ? "stock" : fallback
}

app.get("/lang/:l", (c) => {
  const l = c.req.param("l") === "ar" ? "ar" : "en"
  setCookie(c, "fos_lang", l, { ...COOKIE, httpOnly: false, maxAge: 60 * 60 * 24 * 365 })
  const next = safeLocalPath(c.req.query("next"), new URL(c.req.url).origin)
  return c.redirect(next.replace(/([?&])lang=(en|ar)&?/, "$1"))
})

/**
 * Fetches the products each product_collection section shows. `filter: "in_stock"` keeps only products with stock
 * available now: availability comes from store.products()'s live read (never cached; a failed read counts as sold
 * out, #92), so the section shows nothing it cannot sell, and is hidden when nothing is in stock.
 */
async function sectionProducts(store: Store, ctx: Ctx, sections: any[]) {
  const out: Record<number, any[]> = {}
  await Promise.all(collectionsOf(sections).map(async (s) => {
    // In stock only: read a wider page (the catalog maximum) so sold-out products do not leave the section short.
    // Curated picks (product_ids) keep the merchant's order: choosing them is the opt-in to a sold-out product leading.
    // Every other collection reads the catalog maximum so in-stock products are not hidden behind sold-out ones (D16).
    const limit = s.product_ids?.length ? s.limit : 48
    const r = await store.products(ctx.tenant.region_id, { category_id: s.category_id, ids: s.product_ids, limit, order: s.product_ids?.length ? undefined : "-created_at" })
    const list: any[] = r.products ?? []
    // catalog.unavailable_products (absent = show, the behaviour before the setting): hide leaves sold-out products out, end puts them last, even in a hand-picked collection.
    const policy = unavailablePolicy(ctx.site)
    out[s.i] = s.inStockOnly ? list.filter((p) => !isSoldOut(p)).slice(0, s.limit) : s.product_ids?.length ? applyUnavailable(list, policy, isSoldOut) : applyUnavailable(inStockFirst(list), policy, isSoldOut).slice(0, s.limit)
  }))
  return out
}

/**
 * The related-products rail of a product page (D16 criterion 8): other products of the product's first category, in
 * stock first (the order the catalog gives inside each group), at most four. Sold-out products only fill the rail
 * after at least one in-stock product; a rail with nothing orderable is hidden, never a row of sold-out items. A
 * product without a category gets the newest in-stock products of the store instead. Real catalog data only; a failed
 * read hides the rail (never fails the page).
 */
export const RELATED_LIMIT = 4
async function relatedProducts(store: Store, ctx: Ctx, p: any): Promise<{ list: any[]; sameCategory: boolean }> {
  const cat = p.categories?.[0]
  const r = await store.products(ctx.tenant.region_id, { category_id: cat?.id, limit: 48, order: "-created_at" }).catch(() => ({ products: [] as any[] }))
  const others = ((r.products ?? []) as any[]).filter((x) => x.id !== p.id)
  // With catalog.unavailable_products "hide" a sold-out product never appears in the rail, whatever else is there.
  const pool = applyUnavailable(others, unavailablePolicy(ctx.site), isSoldOut)
  return { list: pool.some((x) => !isSoldOut(x)) ? inStockFirst(pool).slice(0, RELATED_LIMIT) : [], sameCategory: !!cat }
}

/** The live campaign (home page only) and its featured products; never fails the page. */
async function campaignOf(store: Store, ctx: Ctx): Promise<{ c: Campaign; products: any[] } | null> {
  const cmp = liveCampaign(ctx.render?.campaign as Campaign | null, Date.now(), ctx.campaignPreview)
  if (!cmp) return null
  const q = featuredQuery(cmp)
  const products = q ? await store.products(ctx.tenant.region_id, q).then((r: any) => inStock(r.products ?? []), () => []) : []
  return { c: cmp, products }
}

const sitePage = async (c: C, store: Store, ctx: Ctx, page: { title?: any; sections: any[]; seo?: any }, isHome: boolean) => {
  const [products, , categories, services, cmp] = await Promise.all([
    sectionProducts(store, ctx, page.sections),
    withQuickAdd(store, ctx),
    page.sections.some((x: any) => x.type === "category_grid") ? store.categories().catch(() => []) : Promise.resolve([]),
    page.sections.some((x: any) => x.type === "service_list" || (x.type === "booking_cta" && x.service_id)) ? store.bookingServices() : Promise.resolve([]),
    isHome ? campaignOf(store, ctx) : Promise.resolve(null),
  ])
  const s = ctx.site
  const seoTitle = tx(ctx.locale, page.seo?.title) || (isHome ? tx(ctx.locale, s.seo?.title) : "") || (isHome ? localizedName(ctx) : `${tx(ctx.locale, page.title)} · ${localizedName(ctx)}`)
  // The site-wide description belongs to the home page; every other page without its own gets a generated, unique one.
  const desc = tx(ctx.locale, page.seo?.description) || (isHome ? tx(ctx.locale, s.seo?.description) : "") || undefined
  const jsonLd = isHome ? { "@context": "https://schema.org", "@type": "Store", name: localizedName(ctx), url: ctx.origin, ...(s.branding?.logo_url ? { logo: s.branding.logo_url } : {}), ...(s.contact?.phone ? { telephone: s.contact.phone } : {}), ...(s.contact?.email ? { email: s.contact.email } : {}), ...(s.contact?.address ? { address: { "@type": "PostalAddress", streetAddress: tx(ctx.locale, s.contact.address), addressCountry: "BH" } } : {}), currenciesAccepted: String(ctx.tenant.currency_code ?? "bhd").toUpperCase(), sameAs: (s.social ?? []).map((x: any) => x.url) } : undefined
  return c.html(
    <Layout ctx={{ ...ctx, preload: heroPreload(page.sections) }} title={seoTitle} description={desc} jsonLd={jsonLd}>
      {!isHome ? <h1>{tx(ctx.locale, page.title)}</h1> : null}
      {cmp ? <SectionsWithCampaign ctx={ctx} sections={page.sections} products={products} categories={categories} services={services} slot={<CampaignSlot ctx={ctx} c={cmp.c} products={cmp.products} />} /> : <Sections ctx={ctx} sections={page.sections} products={products} categories={categories} services={services} base={isHome ? "/home/sections" : `/pages/@${(page as any).slug}/sections`} />}
    </Layout>
  )
}

app.get("/pages/:slug", async (c) => {
  const { store, ctx } = await context(c)
  const page = (ctx.site?.pages ?? []).find((p: any) => p.slug === c.req.param("slug"))
  if (!page) return errorPage(c, ctx, ctx.t.not_found, 404)
  return sitePage(c, store, ctx, page, false)
})

/**
 * A store with no product to sell (SFX-04) gets a branded coming-soon page instead of an empty home or list. A service
 * business whose site lists services or bookings is not "empty": its sections render as usual.
 */
async function isEmptyStore(store: Store, ctx: Ctx, sections: any[] = []) {
  if (sections.some((x: any) => x.type === "service_list" || x.type === "booking_cta")) return false
  return (await store.productCount(ctx.tenant.region_id)) === 0
}
const comingSoonPage = (c: C, ctx: Ctx) => c.html(<Layout ctx={ctx} title={`${ctx.t.coming_soon} · ${localizedName(ctx)}`} noindex><ComingSoon ctx={ctx} /></Layout>)

app.get("/", async (c) => {
  const { store, ctx } = await context(c)
  if (ctx.site?.home?.sections?.length) {
    if (await isEmptyStore(store, ctx, ctx.site.home.sections)) return comingSoonPage(c, ctx)
    return sitePage(c, store, ctx, ctx.site.home, true)
  }
  // Default home: the product read itself says whether the store is empty (no extra round trip).
  const [cats, prods, cmp] = await Promise.all([store.categories(), store.products(ctx.tenant.region_id, { limit: 48, order: "-created_at" }), campaignOf(store, ctx), withQuickAdd(store, ctx)])
  if (Number(prods.count ?? prods.products?.length ?? 0) === 0) return comingSoonPage(c, ctx)
  const tn = ctx.tenant
  return c.html(
    <Layout ctx={ctx} title={tn.name} description={tn.content?.seo_description?.[ctx.locale]} jsonLd={{ "@context": "https://schema.org", "@type": "Store", name: tn.name, url: ctx.origin, currenciesAccepted: "BHD", areaServed: "BH" }}>
      <section class="hero">
        <h1><bdi>{tn.content?.hero_title?.[ctx.locale] ?? localizedName(ctx)}</bdi></h1>
        {tn.content?.hero_subtitle?.[ctx.locale] ? <p>{tn.content.hero_subtitle[ctx.locale]}</p> : null}
      </section>
      {cmp ? <CampaignSlot ctx={ctx} c={cmp.c} products={cmp.products} /> : null}
      {cats.length ? (
        <nav class="chips" aria-label={ctx.t.categories}>
          {cats.map((k: any) => <a class="chip" href={`/products?category=${k.id}`}><bdi>{loc(ctx.locale, k.name, k.name_ar)}</bdi></a>)}
        </nav>
      ) : null}
      {prods.products.length && applyUnavailable(prods.products as any[], unavailablePolicy(ctx.site), isSoldOut).length ? <><h2>{ctx.t.featured}</h2><div class="grid">{applyUnavailable(inStockFirst(prods.products as any[]), unavailablePolicy(ctx.site), isSoldOut).slice(0, 8).map((p: any, n: number) => <ProductCard p={p} ctx={ctx} lead={cardLead(n)} />)}</div></> : null}
    </Layout>
  )
})

/** Core's search over one category or several (a category and its sub-categories): the ids merged in order without repeats; null when Core has no search route. */
async function searchIn(store: Store, q: string, categoryIds: string[]) {
  if (categoryIds.length <= 1) return store.search(q, categoryIds[0])
  const parts = await Promise.all(categoryIds.map((id) => store.search(q, id)))
  if (parts.some((x) => !x)) return null
  const ids = [...new Set(parts.flatMap((x) => x!.ids))]
  return { ids, count: ids.length, truncated: parts.some((x) => x!.truncated) }
}

/** Products by id in the given order (Medusa reads at most 48 per call): price and live stock come with each. */
async function productsByIds(store: Store, ctx: Ctx, ids: string[]): Promise<any[]> {
  const chunks: string[][] = []
  for (let i = 0; i < Math.min(ids.length, 480); i += 48) chunks.push(ids.slice(i, i + 48))
  const got = (await Promise.all(chunks.map((ch) => store.products(ctx.tenant.region_id, { ids: ch, limit: ch.length }).then((r: any) => r.products ?? [], () => [])))).flat()
  const byId = new Map<string, any>(got.map((p: any) => [p.id, p]))
  return ids.map((id) => byId.get(id)).filter(Boolean)
}

app.get("/products", async (c) => {
  // Independent of the tenant: starts with context(). Caught here so a failure is never an unhandled rejection
  // while context() is awaited; the page then shows no category chips, as /search does.
  let catsOk = true
  const catsP = storeOf(c).categories().catch(() => { catsOk = false; return [] as any[] })
  const { store, ctx } = await context(c)
  const q = (c.req.query("q") ?? "").slice(0, 100)
  const category = c.req.query("category") ?? ""
  const sort = parseSort(c.req.query("sort"))
  const inStockOnly = c.req.query("in_stock") === "1"
  if (q.trim()) setCookie(c, "fos_recent", [q.trim().replace(/\|/g, " ").slice(0, 40), ...(getCookie(c, "fos_recent") ?? "").split("|").filter((x) => x && x !== q.trim())].slice(0, 6).join("|"), { ...COOKIE, maxAge: 60 * 60 * 24 * 90 })
  const [cats] = await Promise.all([catsP, withQuickAdd(store, ctx)])
  // A category this store does not have is a 404, not an empty page (only when the category list was read).
  if (category && catsOk && !cats.some((k: any) => k.id === category)) return errorPage(c, ctx, ctx.t.not_found, 404)
  // Core matches Arabic and English (Arabic folded) and returns the ids; an older Core answers nothing and Medusa's own filter is used.
  // A parent category lists its sub-categories' products too (the header menu nests categories as the catalogue does).
  const catIds = category ? (catsOk ? descendantIds(cats, category).slice(0, 12) : [category]) : []
  const found = await searchIn(store, q.trim(), catIds)
  let all: any[]
  const truncated = !!found?.truncated
  if (found) all = await productsByIds(store, ctx, found.ids)
  else all = ((await store.products(ctx.tenant.region_id, { q: q || undefined, category_id: catIds.length ? catIds : undefined, limit: 48, order: "-created_at" })).products ?? []) as any[]
  if (!q.trim() && !category && !all.length && (await isEmptyStore(store, ctx))) return comingSoonPage(c, ctx)
  // catalog.unavailable_products (absent = show): hide drops sold-out products here, so the count, the pages and the search all agree.
  const policy = unavailablePolicy(ctx.site)
  const listed = applyUnavailable(all, policy, isSoldOut)
  const shown = sortListing(inStockOnly ? listed.filter((p) => !isSoldOut(p)) : listed, sort, (p) => variantPrice(p).amount, isSoldOut)
  const pg = pageOf(shown, parsePage(c.req.query("page")))
  const products = pg.items
  const qs = (extra: Record<string, string>) => "/products?" + new URLSearchParams({ ...(q ? { q } : {}), ...(category ? { category } : {}), ...(sort !== "newest" ? { sort } : {}), ...(inStockOnly ? { in_stock: "1" } : {}), ...extra }).toString()
  const pageHref = (n: number) => qs(n > 1 ? { page: String(n) } : {})
  // Each category is its own page (own title, heading, description and breadcrumb); search, sort and filter views are not indexed.
  const catRow = cats.find((k: any) => k.id === category)
  const heading = q ? `“${q}”` : catRow ? loc(ctx.locale, catRow.name, catRow.name_ar) : ctx.t.shop
  const pageTitle = `${q ? ctx.t.search : heading}${pg.page > 1 ? ` · ${fmt(ctx.t.page_of, pg.page, ctx.locale).replace("{t}", num(pg.pages, ctx.locale))}` : ""} · ${ctx.tenant.name}`
  const crumbs = breadcrumbJsonLd([{ name: ctx.t.crumb_home, url: `${ctx.origin}/` }, { name: ctx.t.shop, url: `${ctx.origin}/products` }, ...(catRow ? [{ name: heading, url: `${ctx.origin}/products?category=${catRow.id}` }] : [])])
  return c.html(
    <Layout ctx={ctx} title={pageTitle} jsonLd={crumbs} noindex={!products.length && !q.trim() && !inStockOnly && sort === "newest"}>
      <section class="hero"><h1>{heading}</h1><p>{fmt(ctx.t.results, truncated && policy === "show" ? found!.count : pg.total, ctx.locale)}</p>{truncated ? <p class="small muted">{fmt(ctx.t.results_truncated, listed.length, ctx.locale)}</p> : null}</section>
      <div class="row" style="justify-content:space-between">
        <nav class="chips" aria-label={ctx.t.categories}>
          <a class={`chip ${category ? "" : "on"}`} href={qs({ category: "" }).replace(/category=&?/, "")}>{ctx.t.all}</a>
          {cats.map((k: any) => <a class={`chip ${k.id === category ? "on" : ""}`} href={qs({ category: k.id })}><bdi>{loc(ctx.locale, k.name, k.name_ar)}</bdi></a>)}
        </nav>
        <form method="get" action="/products" class="row">
          {q ? <input type="hidden" name="q" value={q} /> : null}
          {category ? <input type="hidden" name="category" value={category} /> : null}
          <label class="sr" for="sort">{ctx.t.sort}</label>
          <select id="sort" name="sort" style="width:auto">
            <option value="newest" selected={sort === "newest"}>{ctx.t.newest}</option>
            <option value="price_low" selected={sort === "price_low"}>{ctx.t.price_low}</option>
            <option value="price_high" selected={sort === "price_high"}>{ctx.t.price_high}</option>
          </select>
          <label class="check"><input type="checkbox" name="in_stock" value="1" checked={inStockOnly} /> {ctx.t.in_stock_only}</label>
          <button class="btn ghost" type="submit">{ctx.t.apply}</button>
        </form>
      </div>
      {products.length ? <h2 class="sr">{ctx.t.products}</h2> : null}
      {products.length ? <div class="grid">{products.map((p: any, n: number) => <ProductCard p={p} ctx={ctx} lead={cardLead(n)} />)}</div> : q.trim() || inStockOnly ? (
        <EmptyState id="no-results" level={2} heading={ctx.t.no_results_title} text={ctx.t.no_results_text} action={{ href: "/products", label: ctx.t.see_all }} secondary={{ href: "/search", label: ctx.t.search_again }}>
          {cats.length ? <nav class="chips sug" aria-label={ctx.t.browse_categories_hint}>{cats.map((k: any) => <a class="chip" href={`/products?category=${k.id}`}><bdi>{loc(ctx.locale, k.name, k.name_ar)}</bdi></a>)}</nav> : null}
        </EmptyState>
      ) : (
        <EmptyState id="empty-category" level={2} heading={ctx.t.empty_category_title} text={ctx.t.empty_category_text} action={{ href: "/products", label: ctx.t.see_all }} />
      )}
      {pg.pages > 1 ? (
        <nav class="pager" aria-label={ctx.t.pages}>
          {pg.page > 1 ? <a class="btn ghost" rel="prev" href={pageHref(pg.page - 1)}>{ctx.t.prev_page}</a> : <span />}
          <span class="muted">{fmt(ctx.t.page_of, pg.page, ctx.locale).replace("{t}", num(pg.pages, ctx.locale))}</span>
          {pg.page < pg.pages ? <a class="btn ghost" rel="next" href={pageHref(pg.page + 1)}>{ctx.t.next_page}</a> : <span />}
        </nav>
      ) : null}
    </Layout>
  )
})

app.get("/search", async (c) => {
  const catsP = storeOf(c).categories().catch(() => [])
  const { ctx } = await context(c)
  const cats = await catsP
  const recent = (getCookie(c, "fos_recent") ?? "").split("|").filter(Boolean).slice(0, 6)
  const ar = ctx.locale === "ar"
  return c.html(
    <Layout ctx={ctx} title={ctx.t.search} noindex>
      <section class="hero"><h1>{ctx.t.search}</h1></section>
      <form action="/products" method="get" role="search" class="search-page">
        <label class="sr" for="sq">{ctx.t.search}</label>
        <input id="sq" name="q" type="search" placeholder={ctx.t.search_placeholder} autofocus />
      </form>
      {recent.length ? <><h2 class="sub">{ctx.t.recent_searches}</h2><div class="chips">{recent.map((r) => <a class="chip" href={`/products?q=${encodeURIComponent(r)}`}>{r}</a>)}</div></> : null}
      <h2 class="sub">{ctx.t.browse_categories}</h2>
      <nav class="list-nav"><a href="/products">{ctx.t.all}<span aria-hidden="true">›</span></a>{cats.map((k: any) => <a href={`/products?category=${k.id}`}>{loc(ctx.locale, k.name, k.name_ar)}<span aria-hidden="true">›</span></a>)}</nav>
    </Layout>
  )
})

app.get("/products/:handle", async (c) => {
  const deliveryP = storeOf(c).deliveryOptions() // independent of the tenant and the product (never rejects)
  // The payment reads do not depend on the tenant or the product either: start them with the first round, not after the product.
  const ordersP = Promise.all([storeOf(c).paymentProviders(), storeOf(c).offlineMethods()])
  ordersP.catch(() => undefined) // handled where it is awaited; this only keeps an early return (404) from leaving a rejection unhandled
  const { store, ctx } = await context(c)
  const res = await store.products(ctx.tenant.region_id, { handle: c.req.param("handle"), limit: 1 })
  const p = res.products?.[0]
  if (!p) return errorPage(c, ctx, ctx.t.not_found, 404)
  const variants: any[] = p.variants ?? []
  const chosen = variants.find((v) => v.id === c.req.query("variant")) ?? variants.find((v) => variantStock(v) > 0) ?? variants[0]
  const priceOf = (v: any) => ({ amount: v?.calculated_price?.calculated_amount ?? null, currency: v?.calculated_price?.currency_code ?? ctx.tenant.currency_code ?? "bhd" })
  const stockOf = (v: any) => Math.min(variantStock(v), 99)
  const { amount, currency } = priceOf(chosen)
  const stock = stockOf(chosen)
  const title = loc(ctx.locale, p.title, p.metadata?.title_ar)
  const desc = loc(ctx.locale, p.description, p.metadata?.description_ar)
  // The chosen variant's own photo comes first, so the page follows the shopper's choice (SFX-13).
  const images = [...new Set([chosen?.thumbnail, ...(chosen?.images ?? []).map((i: any) => i.url), p.thumbnail, ...(p.images ?? []).map((i: any) => i.url)].filter(Boolean))] as string[]
  const groups = variantChoices(p, chosen)
  const chosenOut = !!chosen && variantStock(chosen) <= 0
  const url = `${ctx.origin}/products/${p.handle}`
  const cat = p.categories?.[0]
  const catName = cat ? loc(ctx.locale, cat.name, cat.name_ar) : ""
  // Wishlist state for the heart (a real toggle with aria-pressed, SFX-25), read in the same round (private, never cached).
  const [delivery, canOrder, wish, related] = await Promise.all([deliveryP, canTakeOrders(store, ctx, ordersP as Promise<[any[], any[]]>), ctx.loggedIn ? store.customer("GET", "/account/wishlist").catch(() => null) : null, relatedProducts(store, ctx, p)])
  await withQuickAdd(store, ctx, canOrder as boolean)
  const cheapest = (delivery as any[]).filter((o) => o.kind === "delivery" && Number.isFinite(Number(o.amount))).sort((x, y) => Number(x.amount) - Number(y.amount))[0]
  const jsonLd = [
    productJsonLd({
      name: title, description: clip(desc, 500), url, images, brand: ctx.tenant.name, sku: chosen?.sku, currency: String(priceOf(chosen).currency),
      offers: variants.map((v) => ({ sku: v.sku, price: priceOf(v).amount === null ? null : Number(priceOf(v).amount), inStock: stockOf(v) > 0 })),
      shipping: cheapest ? { amount: Number(cheapest.amount), currency: cheapest.currency_code ?? currency } : null,
    }),
    breadcrumbJsonLd([{ name: ctx.t.crumb_home, url: `${ctx.origin}/` }, ...(cat ? [{ name: catName, url: `${ctx.origin}/products?category=${cat.id}` }] : [{ name: ctx.t.shop, url: `${ctx.origin}/products` }]), { name: title, url }]),
  ].filter(Boolean) as object[]
  // One sticky bar on mobile: the product's buy bar replaces the tab bar (SFX-14).
  ctx.hideTabs = true
  const saved = (wish?.items ?? []).find((x: any) => (x.product?.id ?? x.product_id) === p.id) as { id: string } | undefined
  const ar = ctx.locale === "ar"
  const soldOut = variants.every((v) => stockOf(v) <= 0)
  return c.html(
    <Layout ctx={ctx} title={`${title} · ${ctx.tenant.name}`} description={clip(desc)} jsonLd={jsonLd} ogImage={images[0]} ogType="product">
      <div class="pdp">
        <div class="gallery-wrap">
          <div class="pgallery" role="region" aria-label={ctx.t.photos} tabindex={images.length > 1 ? 0 : undefined}>{images.length ? images.map((u, i) => <figure id={`m-${i + 1}`}><Pic src={u} alt={i === 0 ? title : fmt(ctx.t.photo_n, `${num(i + 1, ctx.locale)} / ${num(images.length, ctx.locale)}`)} eager={i === 0} low={i > 0} sizes="(max-width: 760px) 100vw, 560px" />{images.length > 1 ? <figcaption aria-hidden="true"><bdi dir="ltr">{num(i + 1, ctx.locale)} / {num(images.length, ctx.locale)}</bdi></figcaption> : null}</figure>) : <figure class="noimg" />}</div>
          {images.length > 1 ? <nav class="thumbs" aria-label={ctx.t.photos}>{images.map((u, i) => <a href={`#m-${i + 1}`} aria-label={fmt(ctx.t.photo_n, `${num(i + 1, ctx.locale)} / ${num(images.length, ctx.locale)}`)}><Pic src={u} sizes="72px" /></a>)}</nav> : null}
        </div>
        <div class="pinfo">
          <a class="small muted crumb" href={cat ? `/products?category=${cat.id}` : "/products"}>{cat ? <bdi>{loc(ctx.locale, cat.name, cat.name_ar)}</bdi> : ctx.t.back}</a>
          <div class="row" style="justify-content:space-between;align-items:flex-start;flex-wrap:nowrap">
            <h1><bdi>{title}</bdi></h1>
            {saved ? (
              <form method="post" action={`/account/wishlist/${encodeURIComponent(saved.id)}/delete`}><button class="icon heart on" type="submit" aria-pressed="true" aria-label={ctx.t.save_wishlist}>{HEART}</button></form>
            ) : (
              <form method="post" action="/account/wishlist"><input type="hidden" name="product_id" value={p.id} /><input type="hidden" name="back" value={`/products/${p.handle}`} /><button class="icon heart" type="submit" aria-pressed="false" aria-label={ctx.t.save_wishlist}>{HEART}</button></form>
            )}
          </div>
          <div class="price big">{money(amount, currency, ctx.locale)}</div>
          {priceBasis(ctx.locale, ctx.tenant) ? <p class="small muted price-basis">{priceBasis(ctx.locale, ctx.tenant)}</p> : null}
          {soldOut ? null : <p class="small muted">{stock > 0 ? (stock <= 5 ? fmt(ctx.t.only_left, Number(stock), ctx.locale) : ctx.t.in_stock) : ctx.t.out_of_stock}</p>}
          {groups.length && !soldOut ? groups.map((g, gi) => (
            <div class="opts" role="group" aria-labelledby={`opt-${gi}`}>
              <p class="opt-label" id={`opt-${gi}`}>{g.title ? <><bdi>{g.title}</bdi>: </> : ctx.t.choose_option}{g.title ? <strong><bdi>{g.selected}</bdi></strong> : null}</p>
              {g.values.map((x) => <a class={`chip opt-chip${x.on ? " on" : ""}${x.out ? " off" : ""}`} href={`/products/${p.handle}?variant=${encodeURIComponent(x.variant)}`} aria-current={x.on ? "true" : undefined} rel="nofollow"><bdi>{x.value}</bdi>{x.out ? <span class="sr"> ({ctx.t.sold_out})</span> : null}</a>)}
            </div>
          )) : null}
          {!canOrder ? <OrderingSoon ctx={ctx} about={title} /> : chosenOut && !soldOut ? <p class="alert info">{ctx.t.option_sold_out}</p> : soldOut ? (
            <div class="sold-out">
              <strong>{ctx.t.sold_out}</strong>
              <p class="muted">{ctx.t.sold_out_text}</p>
              {contactOf(ctx).whatsapp ? <a class="btn" href={`https://wa.me/${String(contactOf(ctx).whatsapp).replace(/\D/g, "")}?text=${encodeURIComponent(fmt(ctx.t.whatsapp_ask, title))}`} rel="noopener">{ctx.t.ask_whatsapp}</a> : <a class="btn" href={cat ? `/products?category=${cat.id}` : "/products"}>{ctx.t.see_available}</a>}
            </div>
          ) : <form method="post" action="/cart/add" id="buy">
            <input type="hidden" name="variant_id" value={chosen?.id} />
            <div class="row">
              <label class="sr" for="qty">{ctx.t.quantity}</label>
              <input id="qty" class="qty" type="text" name="quantity" value={num(1, ctx.locale)} inputmode="numeric" pattern="[0-9٠-٩۰-۹]*" autocomplete="off" />
            </div>
            <div class="buybar">
              <span class="price mob" aria-hidden="true">{money(amount, currency, ctx.locale)}</span>
              <button class="btn" type="submit">{ctx.t.add_to_cart}</button>
            </div>
            <button class="btn ghost buy-now" type="submit" name="buy_now" value="1">{ctx.t.buy_now}</button>
          </form>}
          {desc ? <div class="desc"><p>{desc}</p></div> : null}
          {delivery.length ? (
            <details class="ship" open>
              <summary>{ctx.t.delivery_pickup}</summary>
              <ul class="plain">{delivery.map((o: any) => <li><strong><bdi>{(ar && o.name_ar) || o.name}</bdi></strong> · {Number(o.amount) > 0 ? money(Number(o.amount), o.currency_code, ctx.locale) : ctx.t.free}{o.pickup ? <span class="small muted" style="display:block"><bdi>{[o.pickup.address, o.pickup.city, o.pickup.hours].filter(Boolean).join(" · ")}</bdi></span> : null}</li>)}</ul>
            </details>
          ) : null}
        </div>
      </div>
      {related.list.length ? (
        <section class="related" aria-labelledby="related-h">
          <h2 id="related-h">{related.sameCategory ? ctx.t.related_title : ctx.t.related_store}</h2>
          <div class="grid">{related.list.map((x: any) => <ProductCard p={x} ctx={ctx} />)}</div>
        </section>
      ) : null}
    </Layout>
  )
})

app.post("/cart/add", async (c) => {
  const { store, ctx } = await context(c)
  if (!(await canTakeOrders(store, ctx))) return c.redirect("/cart", 303)
  const f = await c.req.parseBody()
  const cart = await ensureCart(c, store, ctx.tenant.region_id)
  try {
    await store.addItem(cart.id, String(f.variant_id), Math.max(1, Math.min(20, Number(asciiDigits(String(f.quantity ?? ""))) || 1)))
  } catch (e) {
    return c.redirect(`/cart?error=${codeOf(e)}`, 303)
  }
  if (ctx.loggedIn) await store.customer("POST", "/account/cart", { cart_id: cart.id }).catch(() => undefined)
  if (f.buy_now) return c.redirect("/checkout", 303)
  // A quick add from a product card returns to that card with a confirmation (?added=1); otherwise the cart.
  if (typeof f.back === "string" && f.back) {
    const back = safeLocalPath(f.back, new URL(c.req.url).origin, "", "/cart")
    if (back !== "/cart") {
      const [pathq, hash] = back.split("#")
      const u = new URL(pathq, "https://x")
      u.searchParams.set("added", "1")
      return c.redirect(u.pathname + u.search + (hash ? `#${hash}` : ""), 303)
    }
  }
  return c.redirect("/cart", 303)
})

app.post("/cart/update", async (c) => {
  const { store } = await context(c)
  const f = await c.req.parseBody()
  const id = getCookie(c, "fos_cart")
  try {
    if (id) await store.updateItem(id, String(f.line_id), Math.max(0, Math.min(20, Number(f.quantity) || 0)))
  } catch (e) {
    return c.redirect(`/cart?error=${codeOf(e, "stock")}`, 303)
  }
  return c.redirect("/cart", 303)
})

app.post("/cart/promo", async (c) => {
  const { store, ctx } = await context(c)
  const f = await c.req.parseBody()
  const id = getCookie(c, "fos_cart")
  if (!id) return c.redirect("/cart", 303)
  try {
    await store.applyPromo(id, String(f.code ?? "").trim().toUpperCase().slice(0, 40))
  } catch (e) {
    return c.redirect(`/cart?error=${codeOf(e, "promo")}`, 303)
  }
  return c.redirect("/cart", 303)
})

/** The cart with tax lines that match the business's current VAT status (see vatStale); on a failed refresh, the cart as read. */
async function currentTaxCart(store: any, ctx: any, cart: any) {
  if (!cart || !vatStale(cart, ctx.tenant)) return cart
  return (await store.refreshTaxes(cart.id).catch(() => null)) ?? cart
}

app.get("/cart", async (c) => {
  const { store, ctx } = await context(c)
  const id = getCookie(c, "fos_cart")
  const cart = await currentTaxCart(store, ctx, id ? await store.cart(id).catch(() => null) : null)
  const err = errorText(ctx, c.req.query("error"))
  const promoErr = c.req.query("error") === "promo"
  const [open, lp] = await Promise.all([canTakeOrders(store, ctx), lineProducts(store, ctx, cart?.items ?? [])])
  const titles = lp.titles
  if (!cart || !cart.items?.length) {
    return c.html(<Layout ctx={ctx} title={ctx.t.cart} noindex><EmptyState id="cart-empty" heading={ctx.t.empty_cart_title} text={ctx.t.empty_cart_text} action={{ href: "/products", label: ctx.t.continue_shopping }} /></Layout>)
  }
  return c.html(
    <Layout ctx={ctx} title={`${ctx.t.cart} · ${ctx.tenant.name}`} noindex>
      <section class="hero"><h1>{ctx.t.cart}</h1></section>
      {err && !promoErr ? <div class="alert" role="alert">{err}</div> : null}
      {!open ? <OrderingSoon ctx={ctx} /> : null}
      {cart.items.some((i: any) => overStock(i, lp.stock) !== null) ? <div class="alert" role="alert">{ctx.t.line_over_stock_title}</div> : null}
      <div class="two">
        <div class="panel">
          <table class="lines">
            {cart.items.map((i: any) => {
              const have = overStock(i, lp.stock)
              return (
              <tr>
                <td style="width:64px">{i.thumbnail ? <img src={i.thumbnail} alt="" /> : null}</td>
                <td><bdi>{lineTitle(ctx, i, titles)}</bdi><div class="small muted">{money(Number(i.unit_price), cart.currency_code, ctx.locale)}</div>
                  {have === null ? null : have <= 0 ? <p class="field-error small">{ctx.t.line_unavailable}</p> : (
                    <>
                      <p class="field-error small">{fmt(ctx.t.line_over_stock, have, ctx.locale)}</p>
                      <form method="post" action="/cart/update" style="margin-top:8px"><input type="hidden" name="line_id" value={i.id} /><input type="hidden" name="quantity" value={String(have)} /><button class="btn ghost" type="submit">{fmt(ctx.t.line_set_max, have, ctx.locale)}</button></form>
                    </>
                  )}
                </td>
                <td>
                  <div class="stepper">
                    <form method="post" action="/cart/update"><input type="hidden" name="line_id" value={i.id} /><input type="hidden" name="quantity" value={String(Number(i.quantity) - 1)} /><button type="submit" aria-label={fmt(ctx.t.qty_less, lineTitle(ctx, i, titles))}><span aria-hidden="true">−</span></button></form>
                    <output aria-label={fmt(ctx.t.qty_of, lineTitle(ctx, i, titles))}>{num(Number(i.quantity), ctx.locale)}</output>
                    {Number(i.quantity) < Math.min(20, lp.stock[i.variant_id] ?? Infinity) ? <form method="post" action="/cart/update"><input type="hidden" name="line_id" value={i.id} /><input type="hidden" name="quantity" value={String(Number(i.quantity) + 1)} /><button type="submit" aria-label={fmt(ctx.t.qty_more, lineTitle(ctx, i, titles))}><span aria-hidden="true">+</span></button></form> : <span class="step-max" aria-hidden="true" />}
                  </div>
                  <form method="post" action="/cart/update"><input type="hidden" name="line_id" value={i.id} /><input type="hidden" name="quantity" value="0" /><button class="linkish small" type="submit">{ctx.t.remove}<span class="sr"> <bdi>{lineTitle(ctx, i, titles)}</bdi></span></button></form>
                </td>
              </tr>
              )
            })}
          </table>
          <form method="post" action="/cart/promo" class="row" style="margin-top:16px">
            <label class="sr" for="code">{ctx.t.promo}</label>
            <input id="code" name="code" placeholder={ctx.t.promo} style="max-width:240px" />
            <button class="btn ghost" type="submit">{ctx.t.apply}</button>
            {(cart.promotions ?? []).map((p: any) => <span class="chip on">{p.code}</span>)}
          </form>
          {promoErr ? <p class="field-error" id="code-err" role="alert">{err}</p> : null}
        </div>
        <div class="panel">
          <Totals o={cart} ctx={ctx} shippingPending={!shippingChosen(cart)} />
          <p class="small muted">{cartTotalsNote(ctx.locale, ctx.tenant?.charges_vat === true)}</p>
          {priceBasis(ctx.locale, ctx.tenant, cart) ? <p class="small muted price-basis">{priceBasis(ctx.locale, ctx.tenant, cart)}</p> : null}
          {open ? <a class="btn" style="width:100%;margin-top:8px" href="/checkout">{ctx.t.checkout}</a> : null}
        </div>
      </div>
    </Layout>
  )
})

/**
 * Checkout: one page with progressive sections (customer & delivery method → address or pickup point → payment →
 * review). State lives on the Medusa cart (email, address, shipping method, metadata.sedra_checkout); totals,
 * eligibility and stock are always computed by the server. With customer authentication v2 on, checkout needs a signed-in customer (guest
 * checkout is prohibited, owner 2026-12-04); the flag-off path below is the rollback and still lets a guest through.
 */
type CheckoutState = { mode?: "delivery" | "pickup"; name?: string; phone?: string; option_id?: string; provider?: string; addr?: Record<string, string | null> | null }
const stateOf = (cart: any): CheckoutState => cart?.metadata?.sedra_checkout ?? {}
async function saveState(store: Store, cart: any, patch: CheckoutState) {
  return store.updateCart(cart.id, { metadata: { ...(cart.metadata ?? {}), sedra_checkout: { ...stateOf(cart), ...patch } } })
}
const splitName = (n: string) => { const [f, ...r] = n.trim().split(/\s+/); return { first_name: f ?? "", last_name: r.join(" ") } }

/**
 * Starts the payment-methods read before context(): it does not need the tenant, and the per-request memo hands the
 * same answer to the later paymentProviders() and offlineMethods() calls (never rejects).
 */
const prefetchPayments = (c: C) => void storeOf(c).paymentProviders()

app.get("/checkout", async (c) => {
  prefetchPayments(c)
  const { store, ctx } = await context(c)
  if (!(await canTakeOrders(store, ctx))) return c.redirect("/cart", 303)
  ctx.hideTabs = true
  const id = getCookie(c, "fos_cart")
  const cart = await currentTaxCart(store, ctx, id ? await store.cart(id).catch(() => null) : null)
  if (!cart?.items?.length) return c.redirect("/cart", 303)
  const ar = ctx.locale === "ar"
  const st = stateOf(cart)
  const edit = Number(c.req.query("edit") ?? 0)
  const [profile, saved, delivery, gatewaysAll, offlineAll, policy, titles] = await Promise.all([
    ctx.loggedIn ? store.customer("GET", "/account/profile").catch(() => null) : null,
    ctx.loggedIn ? store.customer("GET", "/account/addresses").catch(() => null) : null,
    store.deliveryOptions(), store.paymentProviders(), store.offlineMethods(), store.checkoutPolicy(cart.id), arabicTitles(store, ctx, cart.items),
  ])
  // Checkout authentication policy (strictest business in the cart), explained before any details are collected.
  const notice = checkoutNotice(policy, ctx.locale, ctx.loggedIn)
  const savedAddresses: any[] = saved?.addresses ?? []
  const pickups = delivery.filter((o: any) => o.kind === "pickup"), deliveries = delivery.filter((o: any) => o.kind === "delivery")
  const gateways = gatewaysAll.filter((p) => p.provider !== "sedra_sandbox" && (p.mode === "live" || sandboxCheckout(ctx)))
  const offline = offlineAll.filter((m) => m.applies_to === "any" || m.applies_to === st.mode)
  const done1 = !!(cart.email && st.mode && st.name)
  const done2 = done1 && !!(cart.shipping_address?.address_1 && st.option_id && (cart.shipping_methods ?? []).length)
  const done3 = done2 && !!st.provider
  const open = edit || (!done1 ? 1 : !done2 ? 2 : !done3 ? 3 : 4)
  // Errors appear inside the step they belong to (a declined payment reopens the payment step with the message in it).
  const err = errorText(ctx, c.req.query("error"))
  const pName = profile ? [profile.first_name, profile.last_name].filter(Boolean).join(" ") : ""
  const optionName = (o: any) => (o ? (ar && o.name_ar) || o.name : "")
  const methodLabel = (pv?: string) => {
    if (!pv) return ""
    if (pv.startsWith("offline:")) { const m = offlineAll.find((x) => x.method === pv.slice(8)); return m ? (ar ? m.name_ar : m.name_en) : pv }
    if (pv.startsWith("sandbox:")) return pv === "sandbox:decline" ? ctx.t.scenario_decline : ctx.t.scenario_success
    return gatewaysAll.find((g) => g.id === pv)?.name ?? pv
  }
  const Sec: FC<{ n: number; title: string; summary?: string; children?: any }> = ({ n, title, summary, children }) => (
    <section class={`co-sec${open === n ? " open" : ""}${n < open && !edit ? " done" : ""}`} aria-labelledby={`co-${n}`}>
      <div class="co-head"><h2 id={`co-${n}`}><span class="co-n">{num(n, ctx.locale)}</span>{title}</h2>{open !== n && summary ? <a class="small" href={`/checkout?edit=${n}`}>{ctx.t.edit}</a> : null}</div>
      {open === n && err ? <div class="alert" role="alert">{err}</div> : null}
      {open === n ? children : summary ? <p class="small muted">{summary}</p> : null}
    </section>
  )
  const canPay = gateways.length || offline.length || sandboxCheckout(ctx)
  // D15 criterion 8: at the review step Core revalidates prices, discounts, tax, delivery and stock and hands back the total to confirm.
  const v2 = !!policy?.customer_auth_v2
  const confirmation = v2 && open === 4 ? await store.checkoutConfirmation(cart.id).catch(() => null) : null
  const changed = v2 ? reconfirmNotice(getCookie(c, "fos_reconfirm"), ctx.locale) : null
  if (changed) deleteCookie(c, "fos_reconfirm", { path: "/" })
  const vt = v2Text(ctx.locale)
  // The Sedra sign-in standard (owner, 2026-12-03; guest checkout prohibited, owner 2026-12-04): with customer authentication v2 a signed-out
  // shopper first sees a DEDICATED sign-in page (the one shared SignInPanel) with every method Core reports operational, before any customer or
  // delivery detail is asked. There is no guest branch: Core refuses the payment and the completion without a signed-in customer anyway. After
  // sign-in the shopper returns here with the cart kept; saved details are prefilled below.
  const live = policy?.sign_in_methods ?? {}
  // checkoutNotice() reports block=true for a signed-out shopper whose cart requires sign-in: that is exactly when the gate is shown. Only a store
  // with no operational sign-in method at all falls through to the notice below (nothing to offer).
  const noSignIn = policy?.reason === "sign_in_unavailable" || policy?.sign_in_available === false
  if (v2 && !ctx.loggedIn && !noSignIn && (live.phone || live.google || live.apple)) {
    const q = "?next=%2Fcheckout"
    return c.html(
      <Layout ctx={ctx} title={`${vt.title} · ${ctx.tenant.name}`} noindex>
        <style>{raw(SIGNIN_CSS)}</style>
        <SignInPanel t={vt} heading="h1" cartKept methods={{ phone: live.phone ? `/account/via/phone${q}` : undefined, google: live.google ? `/account/via/google${q}` : undefined, apple: live.apple ? `/account/via/apple${q}` : undefined }} recoveryHref={`${HUB}/earlier`} terms="https://sedra.one/terms" privacy="https://sedra.one/privacy" />
        <p class="small" style="text-align:center"><a href="/cart">{ctx.t.cart}</a></p>
      </Layout>
    )
  }
  return c.html(
    <Layout ctx={ctx} title={`${ctx.t.checkout} · ${ctx.tenant.name}`} noindex>
      <h1 class="co-title">{ctx.t.checkout}</h1>
      {err && notice.block ? <div class="alert">{err}</div> : null}
      {notice.message ? <div class="alert info" role="status" id="co-auth">{notice.message}{notice.signIn ? <> <a href="/account/login?next=%2Fcheckout">{ctx.t.sign_in}</a></> : null}{notice.verify ? <> <a href="/account/login?next=%2Fcheckout">{ctx.t.verify_contact}</a></> : null}{notice.register ? <> <a href="/account/register?next=%2Fcheckout">{ctx.t.create_account}</a></> : null}</div> : null}
      <div class="two co">
        <div>
          {notice.block ? null : <>
          <Sec n={1} title={ctx.t.customer_delivery} summary={done1 ? `${st.name} · ${cart.email} · ${st.mode === "pickup" ? ctx.t.store_pickup : ctx.t.delivery}` : undefined}>
            <form method="post" action="/checkout/details" class="stack">
              {!ctx.loggedIn && notice.guestAllowed ? <p class="small"><a href="/account/login?next=%2Fcheckout">{ctx.t.sign_in}</a> {ctx.t.or_guest}</p> : null}
              <label for="nm">{ctx.t.full_name}</label><input id="nm" name="name" required autocomplete="name" value={st.name ?? pName} />
              <label for="ph">{ctx.t.mobile}</label><input id="ph" name="phone" type="tel" required autocomplete="tel" value={st.phone ?? profile?.phone ?? "+973"} />
              <label for="em">{ctx.t.email}</label><input id="em" name="email" type="email" required autocomplete="email" value={cart.email ?? profile?.email ?? ""} />
              <fieldset class="seg"><legend>{ctx.t.delivery_method}</legend>
                {deliveries.length || !pickups.length ? <label><input type="radio" name="mode" value="delivery" checked={st.mode !== "pickup"} /> <span>{ctx.t.delivery}</span></label> : null}
                {pickups.length ? <label><input type="radio" name="mode" value="pickup" checked={st.mode === "pickup" || !deliveries.length} /> <span>{ctx.t.store_pickup}</span></label> : null}
              </fieldset>
              <button class="btn" type="submit">{ctx.t.continue}</button>
            </form>
          </Sec>
          <Sec n={2} title={st.mode === "pickup" ? ctx.t.pickup_point : ctx.t.delivery_address} summary={done2 ? `${st.mode === "pickup" ? "" : `${st.addr ? addressLine(st.addr, ctx.locale) : [cart.shipping_address?.address_1, cart.shipping_address?.city].filter(Boolean).join(", ")} · `}${optionName(delivery.find((o: any) => o.id === st.option_id)) || cart.shipping_methods?.[0]?.name || ""}` : undefined}>
            <form method="post" action="/checkout/address" class="stack">
              {st.mode === "pickup" ? (
                pickups.map((o: any, i: number) => <label class="opt"><input type="radio" name="option_id" value={o.id} checked={st.option_id ? st.option_id === o.id : i === 0} required /> <span class="grow"><strong><bdi>{(ar && o.name_ar) || o.name}</bdi></strong><span class="small muted" style="display:block"><bdi>{[o.pickup?.address, o.pickup?.city, o.pickup?.hours].filter(Boolean).join(" · ")}</bdi></span></span><span class="price">{Number(o.amount) > 0 ? money(Number(o.amount), o.currency_code, ctx.locale) : ctx.t.free}</span></label>)
              ) : (
                <>
                  {savedAddresses.map((x, i) => <label class="opt"><input type="radio" name="saved_address_id" value={x.id} checked={i === 0} /> <span class="grow"><bdi>{addressLine(x, ctx.locale)}</bdi></span></label>)}
                  {savedAddresses.length ? <label class="opt"><input type="radio" name="saved_address_id" value="" /> <span class="grow">{ctx.t.new_address}</span></label> : null}
                  <div class="form-grid">
                    <div><label for="ba">{ctx.t.block_area}</label><input id="ba" name="area" autocomplete="address-level3" /></div>
                    <div><label for="rd">{ctx.t.road}</label><input id="rd" name="road" /></div>
                    <div><label for="bd">{ctx.t.building_flat}</label><input id="bd" name="building" /></div>
                    <div><label for="ct">{ctx.t.city}</label><input id="ct" name="city" autocomplete="address-level2" value="Manama" /></div>
                    <div class="full"><label for="ins">{ctx.t.instructions}</label><input id="ins" name="instructions" maxlength={300} /></div>
                    {ctx.loggedIn ? <label class="full opt"><input type="checkbox" name="save_address" value="1" checked /> {ctx.t.save_address}</label> : null}
                  </div>
                  <h3>{ctx.t.delivery_option}</h3>
                  {deliveries.map((o: any, i: number) => <label class="opt"><input type="radio" name="option_id" value={o.id} checked={st.option_id ? st.option_id === o.id : i === 0} required /> <span class="grow"><bdi>{(ar && o.name_ar) || o.name}</bdi>{o.description ? <span class="small muted" style="display:block"><bdi>{o.description}</bdi></span> : null}</span><span class="price">{Number(o.amount) > 0 ? money(Number(o.amount), o.currency_code, ctx.locale) : ctx.t.free}</span></label>)}
                </>
              )}
              <button class="btn" type="submit">{ctx.t.continue}</button>
            </form>
          </Sec>
          <Sec n={3} title={ctx.t.payment} summary={done3 ? methodLabel(st.provider) : undefined}>
            {canPay ? (
              <form method="post" action="/checkout/payment" class="stack">
                <p class="small muted">{ctx.t.choose_method}</p>
                {offline.map((m, i) => <label class="opt"><input type="radio" name="provider" value={`offline:${m.method}`} checked={st.provider ? st.provider === `offline:${m.method}` : i === 0} /> <span class="grow"><strong>{ar ? m.name_ar : m.name_en}</strong><span class="small muted" style="display:block">{(ar ? m.instructions_ar : m.instructions_en) || (m.method === "bank_transfer" ? ctx.t.instructions_after : ctx.t.pay_when_received)}</span></span></label>)}
                {gateways.map((g, i) => <label class="opt"><input type="radio" name="provider" value={g.id} checked={st.provider ? st.provider === g.id : !offline.length && i === 0} /> <span class="grow">{g.name}{g.mode === "sandbox" ? ` (${ctx.t.test})` : ""}</span></label>)}
                {sandboxCheckout(ctx) ? <><p class="small muted">{ctx.tenant.demo_data === false ? ctx.t.test_checkout : ctx.t.sandbox_note}</p><label class="opt"><input type="radio" name="provider" value="sandbox:success" checked={!st.provider && !offline.length && !gateways.length} /> {ctx.t.scenario_success}</label><label class="opt"><input type="radio" name="provider" value="sandbox:decline" /> {ctx.t.scenario_decline}</label></> : null}
                <button class="btn" type="submit">{ctx.t.review_order}</button>
              </form>
            ) : <div class="alert info">{ctx.t.checkout_closed}</div>}
          </Sec>
          {open === 4 ? (
            <section class="co-sec open">
              <div class="co-head"><h2><span class="co-n">4</span>{ctx.t.review_order}</h2></div>
              <table class="lines">{cart.items.map((i: any) => <tr><td><bdi>{lineTitle(ctx, i, titles)}</bdi> × {num(Number(i.quantity), ctx.locale)}</td><td class="price">{money(Number(i.total ?? Number(i.unit_price) * Number(i.quantity)), cart.currency_code, ctx.locale)}</td></tr>)}</table>
              {changed ? <div class="alert" role="alert" id="co-changed"><strong>{vt.changed_title}</strong><br />{changed}<br />{vt.changed_action}</div> : null}
              {v2 && !confirmation ? <div class="alert" role="alert">{ctx.t.error_unavailable}</div> : null}
              {confirmation && !confirmation.can_confirm ? <div class="alert" role="alert">{vt.out_of_stock} <a href="/cart">{ctx.t.cart}</a></div> : null}
              {confirmation ? <p class="co-confirm" role="status"><strong>{vt.confirm_total}: {money(Number(confirmation.total), confirmation.currency_code, ctx.locale)}</strong><br /><span class="small muted">{vt.confirm_note}</span></p> : null}
              <form method="post" action="/checkout/complete">
                <input type="hidden" name="option_id" value={st.option_id} />
                <input type="hidden" name="provider" value={st.provider} />
                <input type="hidden" name="submit_key" value={cart.id} />
                {confirmation ? <input type="hidden" name="confirmation_token" value={confirmation.token} /> : null}
                <button class="btn big-cta" type="submit" disabled={v2 && !confirmation?.can_confirm}>{ctx.t.place_order}</button>
              </form>
              <p class="small muted">{st.provider?.startsWith("offline:") ? ctx.t.not_paid_until : null}</p>
            </section>
          ) : null}
          </>}
        </div>
        <aside class="panel co-sum"><h2>{ctx.t.summary}</h2><Totals o={cart} ctx={ctx} shippingPending={!shippingChosen(cart)} />{priceBasis(ctx.locale, ctx.tenant, cart) ? <p class="small muted price-basis">{priceBasis(ctx.locale, ctx.tenant, cart)}</p> : null}</aside>
      </div>
    </Layout>
  )
})

app.post("/checkout/details", async (c) => {
  const { store, ctx } = await context(c)
  if (!(await canTakeOrders(store, ctx))) return c.redirect("/cart", 303)
  const id = getCookie(c, "fos_cart")
  const cart = id ? await store.cart(id).catch(() => null) : null
  if (!cart) return c.redirect("/cart", 303)
  const f = await c.req.parseBody()
  const s = (k: string, n = 120) => String(f[k] ?? "").trim().slice(0, n)
  if (!s("name") || !s("email", 200)) return c.redirect("/checkout?edit=1&error=details", 303)
  try {
    const mode = f.mode === "pickup" ? "pickup" : "delivery"
    const prev = stateOf(cart)
    await store.updateCart(cart.id, { email: s("email", 200), metadata: { ...(cart.metadata ?? {}), sedra_checkout: { ...prev, name: s("name"), phone: s("phone", 30), mode, ...(prev.mode !== mode ? { option_id: undefined, provider: undefined } : {}) } } })
  } catch (e) { return c.redirect(`/checkout?edit=1&error=${codeOf(e, "details")}`, 303) }
  return c.redirect("/checkout", 303)
})

app.post("/checkout/address", async (c) => {
  const { store, ctx } = await context(c)
  if (!(await canTakeOrders(store, ctx))) return c.redirect("/cart", 303)
  const id = getCookie(c, "fos_cart")
  const cart = id ? await store.cart(id).catch(() => null) : null
  if (!cart) return c.redirect("/cart", 303)
  const f = await c.req.parseBody()
  const s = (k: string, n = 120) => String(f[k] ?? "").trim().slice(0, n)
  const st = stateOf(cart)
  const optionId = s("option_id", 64)
  // Live, never cached or stale: a just-disabled option must not be accepted.
  const delivery = await store.deliveryOptionsLive().catch(() => [] as any[])
  const option = delivery.find((o: any) => o.id === optionId && o.kind === (st.mode === "pickup" ? "pickup" : "delivery"))
  if (!option) return c.redirect("/checkout?edit=2&error=generic", 303)
  const nm = splitName(st.name ?? "")
  let addr: any
  let addrState: CheckoutState["addr"] = null
  if (st.mode === "pickup") {
    // Pickup: no delivery address; the cart carries the customer's contact and the pickup point.
    addr = { ...nm, phone: st.phone ?? "", address_1: (option.pickup?.name ?? option.name).slice(0, 200), address_2: option.pickup?.address?.slice(0, 200), city: option.pickup?.city ?? "Manama", country_code: "bh" }
  } else if (f.saved_address_id && ctx.loggedIn) {
    const x = ((await store.customer("GET", "/account/addresses").catch(() => null))?.addresses ?? []).find((y: any) => y.id === String(f.saved_address_id))
    if (!x) return c.redirect("/checkout?edit=2", 303)
    addrState = { building: x.building ?? null, flat: x.flat ?? null, road: x.road ?? null, block: x.block ?? null, area: x.area ?? x.city ?? null }
    addr = { first_name: x.first_name ?? nm.first_name, last_name: x.last_name ?? nm.last_name, address_1: addressLine({ ...x, label: null }).slice(0, 200), address_2: x.instructions ?? undefined, city: x.city ?? x.area ?? "", phone: x.phone ?? st.phone ?? "", country_code: x.country_code ?? "bh", postal_code: x.postal_code ?? undefined }
  } else {
    const typed = { building: s("building") || null, road: s("road") || null, area: s("area") || null }
    // Stored for the merchant in one language; the shopper's summary is rendered from the fields in their language.
    const line = addressLine(typed, "en")
    if (!line) return c.redirect("/checkout?edit=2&error=address", 303)
    addrState = typed
    addr = { ...nm, phone: st.phone ?? "", address_1: line.slice(0, 200), address_2: s("instructions", 200) || undefined, city: s("city") || s("area") || "Manama", country_code: "bh" }
    if (ctx.loggedIn && f.save_address === "1") await store.customer("POST", "/account/addresses", { first_name: nm.first_name || null, last_name: nm.last_name || null, phone: st.phone ?? null, country_code: "bh", area: s("area") || null, road: s("road") || null, building: s("building") || null, city: s("city") || null, instructions: s("instructions", 300) || null }).catch(() => undefined)
  }
  try {
    await store.updateCart(cart.id, { shipping_address: addr, billing_address: addr })
    await store.call("POST", `/store/carts/${cart.id}/shipping-methods`, { option_id: option.id }, { auth: true })
    await saveState(store, await store.cart(cart.id), { option_id: option.id, addr: st.mode === "pickup" ? null : addrState })
  } catch (e) { return c.redirect(`/checkout?edit=2&error=${codeOf(e)}`, 303) }
  return c.redirect("/checkout", 303)
})

app.post("/checkout/payment", async (c) => {
  const { store, ctx } = await context(c)
  if (!(await canTakeOrders(store, ctx))) return c.redirect("/cart", 303)
  const id = getCookie(c, "fos_cart")
  const cart = id ? await store.cart(id).catch(() => null) : null
  if (!cart) return c.redirect("/cart", 303)
  const f = await c.req.parseBody()
  const pv = String(f.provider ?? "")
  const st = stateOf(cart)
  // Only methods the server reports for this business and this delivery choice are accepted.
  const ok = pv.startsWith("offline:") ? (await store.offlineMethods()).some((m) => `offline:${m.method}` === pv && (m.applies_to === "any" || m.applies_to === st.mode))
    : pv.startsWith("sandbox:") ? sandboxCheckout(ctx) : (await store.paymentProviders()).some((p) => p.id === pv && (p.mode === "live" || sandboxCheckout(ctx)))
  if (!ok) return c.redirect("/checkout?edit=3&error=closed", 303)
  await saveState(store, cart, { provider: pv })
  return c.redirect("/checkout", 303)
})

app.post("/checkout/complete", async (c) => {
  const { store, ctx } = await context(c)
  if (!(await canTakeOrders(store, ctx))) return c.redirect("/cart", 303)
  const id = getCookie(c, "fos_cart")
  if (!id) return c.redirect("/cart", 303)
  const f = await c.req.parseBody()
  // The cart's own delivery choice (saved at the address step and validated against the delivery mode there), its
  // shipping method and the posted one must still be enabled, read live (never a cached or stale list). The order is
  // placed with the saved choice, never a form field, so a shopper cannot swap in a pickup or hidden option here.
  const cart = await store.cart(id).catch(() => null)
  if (!cart) return c.redirect("/cart", 303)
  // VAT that no longer applies is recalculated first, and the shopper reviews the new total before anything is charged.
  if (vatStale(cart, ctx.tenant)) {
    const fresh = await store.refreshTaxes(cart.id).catch(() => null)
    // Recalculated: the shopper reviews the new total. Refresh failed or still stale: nothing can be placed now (never a loop).
    return c.redirect(fresh && !vatStale(fresh, ctx.tenant) ? "/checkout?error=changed" : "/checkout?error=unavailable", 303)
  }
  const optionId = String(stateOf(cart).option_id ?? "")
  if (!optionId) return c.redirect("/checkout?edit=2&error=generic", 303)
  const live = await store.deliveryOptionsLive().catch(() => [] as any[])
  const chosen = [String(f.option_id ?? ""), optionId, ...(cart.shipping_methods ?? []).map((m: any) => m.shipping_option_id)].filter(Boolean) as string[]
  if (!chosen.every((o) => live.some((x: any) => x.id === o))) return c.redirect("/checkout?edit=2&error=generic", 303)
  const choice = String(f.provider ?? (f.scenario ? `sandbox:${f.scenario}` : "sandbox:success"))
  // D15 criterion 8: the confirmation the shopper saw travels with payment-session creation and completion (Core refuses without it).
  const token = String(f.confirmation_token ?? "")
  if (/^sdr_cc_[A-Za-z0-9_-]{20,80}$/.test(token)) {
    store.confirmation = token
    // A gateway payment finishes on /checkout/return: keep the token there too (30 minutes).
    setCookie(c, "fos_cc", token, { ...COOKIE, maxAge: 60 * 30 })
  }
  if (choice.startsWith("offline:")) {
    // Offline payment: the order is placed NOT PAID; the business records the payment when it receives it.
    const method = choice.slice(8)
    if (!(await store.offlineMethods()).some((m) => m.method === method)) return c.redirect("/checkout?edit=3&error=closed", 303)
    try {
      const r = await store.placeOfflineOrder(id, optionId, method)
      if (r.type !== "order") return c.redirect("/checkout?edit=3&error=generic", 303)
      return orderPlaced(c, r.order.id, method)
    } catch (e: any) {
      const mismatch = /needs a (pickup|delivery) option|method_needs/i.test(String(e?.message ?? ""))
      if (mismatch) return c.redirect("/checkout?edit=3&error=mismatch", 303)
      return afterPaymentFailure(c, store, id, e, codeOf(e), method)
    }
  }
  if (!choice.startsWith("sandbox:")) {
    // Gateway payment: the provider's page takes the payment; Sedra confirms it server-side on return.
    const g = (await store.paymentProviders()).find((p) => p.id === choice && p.provider !== "sedra_sandbox")
    if (!g || (g.mode !== "live" && !sandboxCheckout(ctx))) return c.redirect("/checkout?edit=3&error=closed", 303)
    try {
      const url = new URL(c.req.url)
      const to = await store.startGatewayPayment(id, optionId, g.id, `${url.origin}${c.env.BASE_PATH ?? ""}/checkout/return`)
      if (!to || !/^https:\/\//.test(to)) throw new Error("no payment page")
      return c.redirect(to, 303)
    } catch (e) {
      return afterPaymentFailure(c, store, id, e, "payment")
    }
  }
  const scenario = choice === "sandbox:decline" ? "decline" : "success"
  if (!sandboxCheckout(ctx)) return c.redirect("/checkout?edit=3&error=closed", 303)
  try {
    const r = await store.placeOrder(id, optionId, scenario)
    if (r.type !== "order") return c.redirect("/checkout?edit=3&error=payment", 303)
    return orderPlaced(c, r.order.id)
  } catch (e) {
    return afterPaymentFailure(c, store, id, e, "payment")
  }
})

/** How long the buyer's browser may reopen its confirmation page without signing in. */
const LAST_ORDER_S = 15 * 60
/** The order exists: forget the cart and show the confirmation. */
function orderPlaced(c: C, orderId: string, method?: string) {
  deleteCookie(c, "fos_cart", { path: "/" })
  setCookie(c, "fos_last_order", orderId, { ...COOKIE, maxAge: LAST_ORDER_S })
  if (method) setCookie(c, "fos_last_method", method, { ...COOKIE, maxAge: LAST_ORDER_S })
  return c.redirect(`/order/${orderId}`, 303)
}
/**
 * A failed payment step. A timeout or 5xx from Core does not mean nothing happened: Core may have completed the cart
 * after the Worker gave up. The cart is re-read; when Core completed it, the complete call (idempotent: it returns the
 * order already made from that cart) gives the order and the shopper sees the confirmation, never "payment failed".
 * When Core still cannot say, the shopper is told the order may already be placed.
 */
async function afterPaymentFailure(c: C, store: Store, cartId: string, e: unknown, fallback: ErrorCode, method?: string) {
  // D15 criterion 8: Core says the confirmed total no longer holds (price, discount, tax, delivery fee, stock, payment amount): nothing was
  // ordered or charged; the shopper sees what changed in their language and confirms again.
  if (e instanceof StoreApiError && e.status === 409 && RECONFIRM_REASONS.has(String(e.body?.error?.details?.reason))) {
    deleteCookie(c, "fos_cc", { path: "/" })
    setCookie(c, "fos_reconfirm", reconfirmCookie(e.body.error), { ...COOKIE, maxAge: 300 })
    return c.redirect("/checkout", 303)
  }
  const slow = !(e instanceof StoreApiError) ? false : e.status >= 500
  if (!slow) return c.redirect(`/checkout?edit=3&error=${fallback}`, 303)
  const cart = await store.cartStatus(cartId).catch(() => null)
  if (cart && !cart.completed_at) return c.redirect("/checkout?edit=3&error=unavailable", 303)
  const r = cart ? await store.completeCart(cartId).catch(() => null) : null
  if (r?.type === "order" && r.order?.id) return orderPlaced(c, r.order.id, method)
  return c.redirect("/checkout?edit=3&error=pending", 303)
}

/** Back from a payment gateway: Sedra completes the cart only if the provider confirms the payment. */
app.get("/checkout/return", async (c) => {
  const { store, ctx } = await context(c)
  const id = getCookie(c, "fos_cart")
  if (!id) return c.redirect("/cart", 303)
  const cc = getCookie(c, "fos_cc")
  if (cc && /^sdr_cc_[A-Za-z0-9_-]{20,80}$/.test(cc)) store.confirmation = cc
  try {
    const r = await store.completeCart(id)
    if (r.type !== "order") return c.redirect("/checkout?edit=3&error=payment", 303)
    deleteCookie(c, "fos_cc", { path: "/" })
    return orderPlaced(c, r.order.id)
  } catch (e) {
    return afterPaymentFailure(c, store, id, e, "payment")
  }
})

/**
 * Variant choices as links (SFX-13): one group per product option, or one group of variants when the product has no
 * options. Each value links to the variant that keeps the other current choices (else the first with that value), so
 * the server renders that variant's price, stock and photo without JavaScript.
 */
type Choice = { value: string; variant: string; on: boolean; out: boolean }
function variantChoices(p: any, chosen: any): { title: string; selected: string; values: Choice[] }[] {
  const variants: any[] = p.variants ?? []
  if (variants.length < 2) return []
  const val = (v: any, optId: string) => (v.options ?? []).find((x: any) => x.option_id === optId || x.option?.id === optId)?.value
  const options = (p.options ?? []).filter((o: any) => variants.some((v) => val(v, o.id) != null))
  if (!options.length) return [{ title: "", selected: "", values: variants.map((v) => ({ value: v.title ?? "", variant: v.id, on: v.id === chosen?.id, out: variantStock(v) <= 0 })) }]
  return options.map((o: any) => {
    const values = [...new Set(variants.map((v) => val(v, o.id)).filter((x) => x != null))] as string[]
    return {
      title: o.title ?? "",
      selected: val(chosen, o.id) ?? "",
      values: values.map((value) => {
        const keep = (v: any) => options.every((x: any) => (x.id === o.id ? val(v, x.id) === value : val(v, x.id) === val(chosen, x.id)))
        const target = variants.find(keep) ?? variants.find((v) => val(v, o.id) === value)
        return { value, variant: target.id, on: val(chosen, o.id) === value, out: variantStock(target) <= 0 }
      }),
    }
  })
}

/**
 * The products behind cart and order lines (one cached catalogue read): Arabic titles, which live on the product and
 * not on the line, and each variant's stock, so the cart stepper never offers more than can be bought (SFX-15).
 */
async function lineProducts(store: Store, ctx: Ctx, items: any[]): Promise<{ titles: Record<string, string>; stock: Record<string, number> }> {
  const ids = [...new Set(items.map((i) => i.product_id ?? i.variant?.product_id).filter(Boolean))] as string[]
  if (!ids.length) return { titles: {}, stock: {} }
  const r = await store.products(ctx.tenant.region_id, { ids, limit: ids.length }).catch(() => ({ products: [] }))
  const list: any[] = r.products ?? []
  return {
    titles: ctx.locale === "ar" ? Object.fromEntries(list.filter((p) => p.metadata?.title_ar).map((p) => [p.id, p.metadata.title_ar])) : {},
    stock: Object.fromEntries(list.flatMap((p) => (p.variants ?? []).map((v: any) => [v.id, variantStock(v)]))),
  }
}
/** Units the line can still get when its quantity is above what the store can supply (D16 criterion 5); null when the line is fine or its stock is unknown. */
const overStock = (i: any, stock: Record<string, number>): number | null => {
  const have = stock[i.variant_id]
  return have !== undefined && Number.isFinite(have) && Number(i.quantity) > have ? have : null
}
const arabicTitles = async (store: Store, ctx: Ctx, items: any[]) => (await lineProducts(store, ctx, items)).titles
const lineTitle = (ctx: Ctx, i: any, ar: Record<string, string>) => loc(ctx.locale, i.product_title ?? i.title, ar[i.product_id ?? i.variant?.product_id] ?? i.variant?.product?.metadata?.title_ar)

/**
 * Order confirmation (SFX-08): what happens next, the payment state in plain words, delivery or pickup details, how to
 * reach the store, a printable receipt, and "save this order to your account" through the existing guest-order claim.
 */
app.get("/order/:id", async (c) => {
  const { store, ctx } = await context(c)
  const oid = c.req.param("id")
  // Only the buyer's browser (the short-lived fos_last_order cookie) sees this confirmation. A signed-in shopper without
  // that cookie goes to the account's order page, which Core answers only for the customer's own orders; anyone else
  // gets a 404. The order is never read here without the cookie.
  if (getCookie(c, "fos_last_order") !== oid) {
    if (ctx.loggedIn && /^[A-Za-z0-9_]{1,64}$/.test(oid)) return c.redirect(`/account/orders/${oid}`, 303)
    return errorPage(c, ctx, ctx.t.not_found, 404)
  }
  const o = await store.order(oid).catch(() => null)
  if (!o) return errorPage(c, ctx, ctx.t.not_found, 404)
  const lastMethod = getCookie(c, "fos_last_method")
  const [offline, delivery, titles] = await Promise.all([store.offlineMethods(), store.deliveryOptions(), arabicTitles(store, ctx, o.items ?? [])])
  const pay = lastMethod ? offline.find((m) => m.method === lastMethod) : undefined
  const ar = ctx.locale === "ar"
  const sm = (o.shipping_methods ?? [])[0]
  const opt = delivery.find((x: any) => x.id === sm?.shipping_option_id)
  const pickup = opt?.kind === "pickup"
  const methodName = opt ? (ar && opt.name_ar) || opt.name : sm?.name
  const ps = String(o.payment_status ?? "")
  const payState = pay ? ctx.t.payment_pending : ["captured", "paid"].includes(ps) ? ctx.t.pay_paid : ps === "authorized" ? ctx.t.pay_authorized : ctx.t.pay_not_yet
  const test = sandboxCheckout(ctx) // #100: test businesses only
  const a = o.shipping_address
  const steps = [ctx.t.st_received, ctx.t.st_preparing, pickup ? ctx.t.st_ready : ctx.t.st_on_the_way, pickup ? ctx.t.st_collected : ctx.t.st_delivered]
  return c.html(
    <Layout ctx={ctx} title={`${ctx.t.order} #${o.display_id}`} noindex>
      <div class="confirm">
        <span class="ok-mark" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg></span>
        <h1>{ctx.t.order_received}</h1>
        <p>{ctx.t.order} #{o.display_id}</p>
        <ol class="timeline" aria-label={ctx.t.next_steps}>{steps.map((x, i) => <li class={i === 0 ? "done" : ""} aria-current={i === 0 ? "step" : undefined}>{x}</li>)}</ol>
      </div>
      <div class="two confirm-grid">
        <div>
          <section class="panel" aria-labelledby="pay-h">
            <h2 id="pay-h">{ctx.t.payment}</h2>
            <p><span class="chip">{payState}</span>{!pay && test && ps ? <span class="small muted"> · {ctx.t.pay_test}</span> : null}</p>
            {pay ? <p class="small muted">{ctx.t.follow_instructions}</p> : null}
            {pay ? (
              <>
                <h3>{ctx.t.payment_instructions}: {ar ? pay.name_ar : pay.name_en}</h3>
                {(ar ? pay.instructions_ar : pay.instructions_en) ? <p><bdi>{ar ? pay.instructions_ar : pay.instructions_en}</bdi></p> : null}
                {pay.bank ? (
                  <table class="lines">
                    <tr><td>{ctx.t.bank_name}</td><td><bdi>{pay.bank.bank_name}</bdi></td></tr>
                    <tr><td>{ctx.t.account_name}</td><td><bdi>{pay.bank.account_name}</bdi></td></tr>
                    <tr><td>{ctx.t.iban}</td><td dir="ltr">{pay.bank.iban}</td></tr>
                    {pay.bank.swift ? <tr><td>{ctx.t.swift}</td><td dir="ltr">{pay.bank.swift}</td></tr> : null}
                  </table>
                ) : null}
                {pay.bank && (ar ? pay.bank.reference_instructions_ar : pay.bank.reference_instructions_en) ? <p class="small"><bdi>{ar ? pay.bank.reference_instructions_ar : pay.bank.reference_instructions_en}</bdi> #{o.display_id}</p> : null}
              </>
            ) : null}
          </section>
          <section class="panel" aria-labelledby="del-h">
            <h2 id="del-h">{pickup ? ctx.t.pickup_details : ctx.t.delivery_details}</h2>
            {methodName ? <p><strong><bdi>{methodName}</bdi></strong></p> : null}
            {pickup && opt?.pickup ? <p class="small muted"><bdi>{[opt.pickup.name, opt.pickup.address, opt.pickup.city, opt.pickup.hours].filter(Boolean).join(" · ")}</bdi></p> : null}
            {!pickup && a ? <p class="small muted"><bdi>{[a.address_1, a.address_2, a.city].filter(Boolean).join(ctx.t.list_sep)}</bdi></p> : null}
            <p class="small">{pickup ? ctx.t.next_pickup : ctx.t.next_delivery}</p>
          </section>
          <section class="panel no-print" aria-labelledby="help-h">
            <h2 id="help-h">{ctx.t.questions}</h2>
            <ContactActions ctx={ctx} about={`${ctx.t.order} #${o.display_id}`} />
            {!contactOf(ctx).whatsapp && !contactOf(ctx).phone && !contactOf(ctx).email ? <p class="small muted">{ctx.t.keep_number}</p> : null}
          </section>
        </div>
        <div>
          <section class="panel receipt" aria-labelledby="rc-h">
            <h2 id="rc-h">{ctx.t.order} #{o.display_id}</h2>
            <table class="lines">{(o.items ?? []).map((i: any) => <tr><td><bdi>{lineTitle(ctx, i, titles)}</bdi></td><td>× {num(Number(i.quantity), ctx.locale)}</td><td class="price">{money(Number(i.unit_price) * Number(i.quantity), o.currency_code, ctx.locale)}</td></tr>)}</table>
            <Totals o={o} ctx={ctx} />
            <p class="small muted no-print">{ctx.t.print_hint}</p>
          </section>
          <section class="panel no-print" aria-labelledby="save-h">
            <h2 id="save-h">{ctx.t.save_order}</h2>
            {ctx.loggedIn ? (
              <form method="post" action="/account/claim"><button class="btn" type="submit">{ctx.t.save_order_btn}</button></form>
            ) : (
              <>
                <p class="small">{ctx.t.save_order_text}</p>
                <a class="btn" href={`/account/login?next=${encodeURIComponent("/account/orders?claim=1")}`}>{ctx.t.save_order_signin}</a>
              </>
            )}
          </section>
        </div>
      </div>
      <a class="btn ghost no-print" href="/products">{ctx.t.continue_shopping}</a>
    </Layout>
  )
})

/** `next`: where to return after registering (already validated with safeLocalPath; "" when none). */
const authForm = (ctx: Ctx, mode: "login" | "register", err?: string, next = "") => (
  <Layout ctx={ctx} title={mode === "login" ? ctx.t.sign_in : ctx.t.register}>
    <section class="hero"><h1>{mode === "login" ? ctx.t.sign_in : ctx.t.register}</h1></section>
    {err ? <div class="alert">{err}</div> : null}
    <form class="panel" method="post" action={`/account/${mode}`} style="max-width:460px">
      {mode === "register" && next ? <input type="hidden" name="next" value={next} /> : null}
      {mode === "register" ? (
        <div class="form-grid">
          <div><label for="fn">{ctx.t.first_name}</label><input id="fn" name="first_name" required autocomplete="given-name" /></div>
          <div><label for="ln">{ctx.t.last_name}</label><input id="ln" name="last_name" required autocomplete="family-name" /></div>
        </div>
      ) : null}
      <label for="em" style="margin-top:12px">{ctx.t.email}</label><input id="em" name="email" type="email" required autocomplete="email" />
      <label for="pw" style="margin-top:12px">{ctx.t.password}</label><input id="pw" name="password" type="password" required minlength={8} autocomplete={mode === "login" ? "current-password" : "new-password"} />
      <button class="btn" style="margin-top:16px;width:100%" type="submit">{mode === "login" ? ctx.t.sign_in : ctx.t.register}</button>
      <p class="small"><a href={mode === "login" ? "/account/register" : "/account/login"}>{mode === "login" ? ctx.t.register : ctx.t.sign_in}</a></p>
    </form>
  </Layout>
)

storeAccountRoutes(app, { context, Layout, signIn: (c, token) => signIn(c, token) })
/**
 * Customer authentication v2 (D15): Core announces it on the providers answer. With it on, password sign-in and
 * registration are gone for customers (Core closes the API routes too), so these pages go back to the sign-in choices.
 */
const passwordRetired = async (c: C, next: () => Promise<void>) => {
  const { store } = await context(c)
  const p = await store.customer("GET", "/auth/providers", undefined, { central: true }).catch(() => null)
  return customerAuthV2(p) ? c.redirect("/account/login", 303) : next()
}
app.get("/account/register", passwordRetired)
app.post("/account/register", passwordRetired)
app.post("/account/login", passwordRetired)
app.get("/account/login", passwordRetired, async (c) => c.html(authForm((await context(c)).ctx, "login")))
/** A return path after registering (checkout's notice links here with next=/checkout); "" when absent or unsafe. */
const registerNext = (c: C, v: unknown) => (typeof v === "string" && v ? safeLocalPath(v, new URL(c.req.url).origin, "", "") : "")
app.get("/account/register", async (c) => c.html(authForm((await context(c)).ctx, "register", undefined, registerNext(c, c.req.query("next")))))

async function signIn(c: C, token: string) {
  setCookie(c, "fos_ct", token, { ...COOKIE, maxAge: cookieMaxAge(token) })
  const s = new Store(c.env, token)
  await s.linkCustomer().catch(() => undefined)
  // Persistent cart: attach this browser's guest cart to the account, or recover the account's open cart here.
  const guest = getCookie(c, "fos_cart")
  if (guest) {
    if (await s.attachCart(guest)) await s.customer("POST", "/account/cart", { cart_id: guest }).catch(() => undefined)
  } else {
    const saved = await s.customer("GET", "/account/cart").catch(() => null)
    if (saved?.cart_id) setCookie(c, "fos_cart", saved.cart_id, { ...COOKIE, maxAge: 60 * 60 * 24 * 30 })
  }
}

app.post("/account/login", async (c) => {
  const { store, ctx } = await context(c)
  const f = await c.req.parseBody()
  try {
    await signIn(c, await store.login(String(f.email), String(f.password)))
    return c.redirect("/account", 303)
  } catch {
    return c.html(authForm(ctx, "login", ctx.t.error_login), 401)
  }
})

app.post("/account/register", async (c) => {
  const { store, ctx } = await context(c)
  const f = await c.req.parseBody()
  try {
    await signIn(c, await store.register(String(f.email), String(f.password), String(f.first_name).slice(0, 60), String(f.last_name).slice(0, 60)))
    return c.redirect(registerNext(c, f.next) || "/account", 303)
  } catch (e) {
    return c.html(authForm(ctx, "register", e instanceof StoreApiError && e.status < 500 ? ctx.t.error_register : ctx.t.error_generic, registerNext(c, f.next)), 400)
  }
})

app.post("/account/logout", async (c) => {
  // Server-side first (best effort): Core ends all of this customer's sessions, copied tokens and custom-domain stores included. The
  // cookies below are cleared whether or not it answers. The store token, else the central one (same host at sedra.one/<address>).
  const onHub = new URL(c.req.url).hostname === new URL(HUB).hostname
  await revokeSessionsBestEffort(c.env, [getCookie(c, "fos_ct"), onHub ? getCookie(c, "sedra_ct") : undefined], waitUntilOf(c))
  deleteCookie(c, "fos_ct", { path: "/" })
  deleteCookie(c, "fos_cart", { path: "/" })
  // One sign-out ends the central session too. A store at sedra.one/<address> shares the hub's host, so the central cookie is cleared
  // here; a store on its own domain cannot reach it, so its next sign-in asks the central page to sign in afresh (fos_lo -> prompt=login)
  // instead of handing the old central session straight back.
  if (onHub) deleteCookie(c, "sedra_ct", { path: "/account" })
  else setCookie(c, "fos_lo", "1", { ...COOKIE, path: "/", maxAge: 30 * 24 * 3600 })
  // Unprefixed like every redirect here: at sedra.one/<address> the address layer (address.ts) adds the base to the Location.
  return c.redirect("/", 303)
})

app.get("/robots.txt", (c) => {
  const b = new URL(c.req.url).origin + (c.env.BASE_PATH ?? "")
  const p = c.env.BASE_PATH ?? ""
  return c.text(`User-agent: *\nAllow: /\nDisallow: ${p}/cart\nDisallow: ${p}/checkout\nDisallow: ${p}/account\nSitemap: ${b}/sitemap.xml\n`, 200, { "cache-control": "public, max-age=3600" })
})

/** Every published product (handle and last change) for the sitemap: catalog reads of 48, no stock, cached. */
async function sitemapProducts(store: Store, ctx: Ctx): Promise<{ handle: string; updated_at?: string }[]> {
  const out: { handle: string; updated_at?: string }[] = []
  for (let offset = 0; offset < 960; offset += 48) {
    const r = await store.catalogPage(ctx.tenant.region_id, offset, 48)
    out.push(...r.products)
    if (offset + 48 >= r.count || !r.products.length) break
  }
  return out
}

app.get("/sitemap.xml", async (c) => {
  const { store, ctx } = await context(c)
  const [products, cats] = await Promise.all([sitemapProducts(store, ctx), store.categories().catch(() => [] as any[])])
  const def = defaultLocaleOf(ctx.tenant)
  const pages = ((ctx.site?.pages ?? []) as any[]).filter((p) => p?.slug)
  const entries: { path: string; lastmod?: string }[] = [
    { path: "/" }, { path: "/products" },
    ...cats.map((k: any) => ({ path: `/products?category=${k.id}` })),
    ...pages.map((p) => ({ path: `/pages/${p.slug}` })),
    ...products.map((p) => ({ path: `/products/${p.handle}`, lastmod: p.updated_at })),
  ]
  const x = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;")
  const day = (d?: string) => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : undefined)
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${entries.map((e) => `<url><loc>${x(variantUrl(ctx.origin, e.path, def, def))}</loc>${day(e.lastmod) ? `<lastmod>${day(e.lastmod)}</lastmod>` : ""}${alternates(ctx.origin, e.path, def).map((a) => `<xhtml:link rel="alternate" hreflang="${a.hreflang}" href="${x(a.href)}"/>`).join("")}</url>`).join("")}</urlset>`
  return c.body(xml, 200, { "content-type": "application/xml", "cache-control": "public, max-age=3600" })
})

app.get("/health", (c) => c.json({ service: "sedra-storefront", ok: true }))

app.notFound(async (c) => {
  // Only GET and HEAD render a page (and pass the publication gate). Anything else that matched no route (OPTIONS, PUT, ...) is a bare 404: no render from cached reads, no Core call.
  if (c.req.method !== "GET" && c.req.method !== "HEAD") return c.body(null, 404, { "cache-control": "no-store" })
  // Files a browser asks for on its own (favicon.ico, apple-touch-icon.png, source maps): a tiny 404 with no Core
  // calls, so every page view does not render a second, full store page in the background.
  if (/\.(ico|png|jpe?g|gif|svg|webp|css|js|map|txt|json|woff2?)$/i.test(new URL(c.req.url).pathname)) return c.body(null, 404, { "cache-control": "public, max-age=3600" })
  try {
    const { ctx } = await context(c)
    return errorPage(c, ctx, ctx.t.not_found, 404)
  } catch (e) {
    if (e instanceof StoreOffline) return offlinePage(c, e)
    throw e
  }
})

/** Standalone page when even the store's own settings cannot be loaded (backend down or restarting). */
const unavailablePage = (c: C) =>
  c.html(
    `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>المتجر غير متاح مؤقتًا · Temporarily unavailable</title><style>body{margin:0;font:17px/1.6 system-ui,sans-serif;background:#fff;color:#111;display:grid;place-items:center;min-height:100vh;padding:24px;text-align:center}main{max-width:480px}h1{font-size:24px;margin:0 0 8px}p{margin:0 0 20px}a{display:inline-block;padding:12px 20px;border-radius:8px;background:#111;color:#fff;text-decoration:none}a:focus-visible{outline:3px solid #111;outline-offset:2px;box-shadow:0 0 0 2px #fff}hr{margin:28px 0;border:0;border-top:1px solid #ddd}</style></head><body><main><h1>المتجر غير متاح مؤقتًا</h1><p>نعمل على إعادته خلال لحظات. يرجى المحاولة مرة أخرى.</p><a href="./">حاول مرة أخرى</a><hr><div lang="en" dir="ltr"><h1>This store is temporarily unavailable</h1><p>It should be back in a moment. Please try again.</p><a href="./">Try again</a></div></main></body></html>`,
    503,
    { "retry-after": "30", "cache-control": "no-store" },
  )

app.onError(async (err, c) => {
  if (err instanceof StoreOffline) return offlinePage(c, err)
  // Core refused the shopper's session (signed out elsewhere): the cookies are dropped by the session middleware; the visitor signs in again.
  if (err instanceof StoreApiError && err.status === 401 && stores.get(c)?.sessionRejected) return c.redirect("/account/login", 303)
  console.error(err)
  // Backend unreachable or timed out: say so with Retry-After; never a bare status or an internal message.
  if (err instanceof StoreApiError && err.status === 503) return unavailablePage(c)
  try {
    const { ctx } = await context(c)
    return errorPage(c, ctx, ctx.t.error_generic, 500)
  } catch {
    return unavailablePage(c)
  }
})

export default {
  async fetch(req: Request, env: Env, ctx: any) {
    setCatalogImageSizes(env.CATALOG_IMAGE_SIZES === "1")
    const url = new URL(req.url)
    if (url.pathname === "/_sedra/edge-health") return readEdgeHealth(req, env)
    const obs = new Obs(ctx)
    // Stale-if-error (one hour at most) only for anonymous public page views: never with a cookie or authorization,
    // never on cart, checkout, payment, account, customer or order paths (edge.ts staleIfErrorRequest).
    obs.staleIfError = staleIfErrorRequest(req.method, url.pathname, url.search, req.headers.get("cookie"), req.headers.get("authorization")).ok
    // Per-request copy: the shopper's IP (set by Cloudflare's edge) is signed on Core calls (medusa.ts, client-ip.ts),
    // and the request's Core timings (edge.ts).
    const e: Env = { ...env, CLIENT_IP: req.headers.get("cf-connecting-ip") ?? undefined, OBS: obs }
    let res: Response
    try {
      // One digit-system slot per request: context() fills it from the business once the tenant is read.
      res = await numeralsStore.run({ mode: numeralsOf(null) }, async () => (await handleAddress(app, req, e, ctx)) ?? (await app.fetch(req, e, ctx)))
    } catch (err) {
      // Outside the app (address resolution): same answer as the app's unavailable page, never an internal message.
      console.error(JSON.stringify({ msg: "storefront.error", kind: err instanceof StoreApiError ? `core_${err.status}` : "error" }))
      res = new Response("Temporarily unavailable. Please try again. / غير متاح مؤقتًا. يرجى المحاولة مرة أخرى.", { status: 503, headers: { "retry-after": "30", "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" } })
    }
    const inner = env.ROOT_HOST && url.hostname === env.ROOT_HOST ? "/" + url.pathname.split("/").slice(2).join("/") : url.pathname
    // Server-Timing only for a debug request carrying the edge-health token, and never on shopper-specific pages.
    const debug = !!env.EDGE_HEALTH_TOKEN && sameSecret(req.headers.get("x-sedra-debug") ?? "", env.EDGE_HEALTH_TOKEN)
    return obs.finish(req, res, routeOf(inner), debug && !isPrivatePage(inner))
  },
  async scheduled(event: { cron?: string }, env: Env, ctx: { waitUntil: (p: Promise<unknown>) => void }) {
    ctx.waitUntil(runEdgeProbe(env, event?.cron))
  },
}
