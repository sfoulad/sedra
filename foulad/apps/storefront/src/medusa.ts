import type { CartCheckoutPolicy } from "./checkout-notice"
import { signedClientIpHeaders } from "./client-ip"
import { coreCall, edgeRule, type Obs } from "./edge"

/** Minimal Medusa Store API client for Workers (no SDK dependency, fetch only). */
export type Env = {
  MEDUSA_URL: string
  PUBLISHABLE_KEY: string
  STORE_ORIGIN?: string
  /** "1" on the multi-business sites worker: the business is chosen by the request's hostname. */
  HOST_ROUTING?: string
  /** "sedra.one" on the sites worker: requests for sedra.one/<address>/… are served by address. */
  ROOT_HOST?: string
  /** Set internally for address requests ("/fouladstore"); never configured. */
  BASE_PATH?: string
  /** "1" once the backend's optimise-catalog-images script has made every catalog photo size (see image-sizes.ts). */
  CATALOG_IMAGE_SIZES?: string
  /** "1" inlines the web font rules in the page instead of linking Google's stylesheet, which blocks rendering (font-css.ts). */
  INLINE_FONTS?: string
  /** Worker secret shared with Core: signs the shopper's IP on Core calls (client-ip.ts). */
  SEDRA_STOREFRONT_IP_SECRET?: string
  /** Set internally per request (address.ts) when a valid-looking private QA link cookie came with it; sent to Core, which verifies it. Never configured. */
  QA_LINK?: string
  /** Set internally per request from cf-connecting-ip (index.tsx); never configured. */
  CLIENT_IP?: string
  /** Public Firebase web configuration for the phone sign-in page only (phone-signin.ts; never secrets). */
  FIREBASE_WEB_API_KEY?: string
  FIREBASE_WEB_APP_ID?: string
  FIREBASE_PROJECT_ID?: string
  /** reCAPTCHA Enterprise site key registered for App Check (web). */
  FIREBASE_APP_CHECK_SITE_KEY?: string
  /** "0" turns the edge (Cache API) cache for public Store API reads off. Default on. */
  EDGE_CACHE?: string
  /** "1" enables the scheduled edge health probe (needs the EDGE_HEALTH KV binding; inert without it). */
  EDGE_PROBE?: string
  /** Probe targets "name=url,name=url" (defaults in edge-probe.ts). */
  EDGE_PROBE_URLS?: string
  /** KV namespace holding the latest probe results (optional binding; owner confirmation before adding). */
  EDGE_HEALTH?: KVNamespace
  /** Secret: bearer token Core presents to read /_sedra/edge-health. The endpoint is 404 without it. */
  EDGE_HEALTH_TOKEN?: string
  /** Set internally per request (timings for Server-Timing and logs); never configured. */
  OBS?: Obs
  /** "1" enables the anonymous HTML cache (phase B). Off by default; EDGE_CACHE=0 also turns it off. */
  HTML_CACHE?: string
  /** Version metadata binding: its id is part of HTML cache keys, so each deploy starts a fresh HTML cache. */
  CF_VERSION_METADATA?: { id: string; tag?: string }
  /** Set internally on a background HTML refresh; never configured. */
  HTML_REVALIDATE?: boolean
}

export class StoreApiError extends Error {
  constructor(public status: number, message: string, public body?: any) {
    super(message)
  }
}

/** Product fields that may be cached: no stock or availability. */
/** Core's search page size, and how many matches one listing reads (the rest is reported as truncated). */
const SEARCH_PAGE = 200
export const SEARCH_READ_MAX = 480
export const CATALOG_FIELDS = "id,title,handle,subtitle,description,thumbnail,metadata,*categories,images.url,*options,*options.values,*variants.options,*variants.calculated_price,variants.sku,variants.title,variants.thumbnail,variants.images.url"
/** Availability fields, always read live (never cached, never stale). */
export const STOCK_FIELDS = "id,variants.id,variants.inventory_quantity,variants.manage_inventory"

/**
 * Puts live availability on a (possibly cached) catalog answer. A variant the live read does not return, or every
 * variant when the live read failed, is unavailable (managed, quantity 0): availability is never guessed or stale.
 */
export function withLiveStock(catalog: any, stock: any | null) {
  const live = new Map<string, { inventory_quantity: number; manage_inventory: boolean }>()
  for (const p of stock?.products ?? []) for (const v of p.variants ?? []) live.set(v.id, { inventory_quantity: Number(v.inventory_quantity ?? 0), manage_inventory: !!v.manage_inventory })
  const products = (catalog?.products ?? []).map((p: any) => ({
    ...p,
    variants: (p.variants ?? []).map((v: any) => ({ ...v, ...(live.get(v.id) ?? { inventory_quantity: 0, manage_inventory: true }) })),
  }))
  return { ...catalog, products }
}

/** Request-level inputs that are part of every public cache key (see edge.ts canonicalKey). */
export type KeyHints = { host: string; base: string; locale: string; currency: string; version?: string }

const api = (env: Env) => env.MEDUSA_URL.replace(/\/$/, "")

/**
 * Time limits for Store API calls (SFX-15): a stalled backend (about 15 s at a Railway boot) must not hang every page.
 * Reads give up after 3 s, writes after 10 s; placing an order gets 20 s so a slow payment is not cut off mid-way.
 * A timeout or network failure becomes a 503 StoreApiError (after the edge layer's stale-if-error fallback for
 * public reads), which the Worker renders as a branded "try again" page. This is the only timeout mechanism.
 */
export const GATE_TIMEOUT_MS = 2_000
export const timeoutFor = (method: string, path: string) => (method === "GET" ? (path.split("?")[0] === "/store/sedra/storefront-state" ? GATE_TIMEOUT_MS : 3_000) : /\/complete$/.test(path.split("?")[0]) ? 20_000 : 10_000)
async function send(url: string, init: RequestInit, ms: number) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(ms) })
  } catch {
    throw new StoreApiError(503, "Store API unavailable", { reason: "unavailable" })
  }
}

/** One Core call through the edge layer: timing, and (public reads only) the edge cache with stale fallback. */
async function core(env: Env, hints: KeyHints | undefined, path: string, init: RequestInit & { method: string }, hasAuth: boolean) {
  // Private QA link (D15 qa mode): Core verifies it (signature, expiry, test business) and otherwise ignores it.
  if (env.QA_LINK) init = { ...init, headers: { ...(init.headers as Record<string, string> | undefined), "x-sedra-qa-link": env.QA_LINK } }
  return coreCall({
    url: api(env) + path, path, init, method: init.method, hasAuth,
    send: (url, i) => send(url, i, timeoutFor(init.method, path)),
    key: { api: api(env), pk: (init.headers as any)?.["x-publishable-api-key"] ?? "", host: hints?.host ?? "-", base: hints?.base ?? env.BASE_PATH ?? "", locale: hints?.locale ?? "default", currency: hints?.currency ?? "default", version: hints?.version },
    obs: env.OBS, edge: env.EDGE_CACHE !== "0",
  })
}

/** Public site resolution (/sedra/sites/resolve) by address or host; cached at the edge. null when unknown. */
export async function resolveSite(env: Env, params: Record<string, string>, hints?: KeyHints) {
  const r = await core(env, hints, `/sedra/sites/resolve?${new URLSearchParams(params)}`, { method: "GET" }, false)
  return r.ok ? r.json ?? null : null
}

// Isolate-local cache for other PUBLIC reads that are not edge-cached (payment providers). Never carts, customers, orders.
const publicCache = new Map<string, { at: number; value: any }>()
const PUBLIC_TTL_MS = 30_000

/** Customer API paths that never need (and must not be blocked by) a session: public reads and sign-in starts. */
const PUBLIC_CUSTOMER_PATHS = /^\/auth\/(providers|phone\/config|phone\/start|email\/start)(\?|$)/

export class Store {
  /** Inputs added to public cache keys; set by the storefront per request. */
  hints?: KeyHints
  /**
   * true on cart, checkout, account and order pages and on every POST: no read is cached or served stale (tenant
   * policy, delivery, prices), so decisions are made on Core's current answer.
   */
  live = false
  /** Per-request memo of GET calls (deduplicates the same read within one page; cleared by any mutation). */
  private memo = new Map<string, Promise<any>>()
  /** D15 criterion 8: the checkout confirmation token, sent with payment-session creation and cart completion. */
  confirmation?: string
  /**
   * Set when Core answered 401 to a call that carried the shopper's session token (sign-out elsewhere: `session_revoked`, or an expired or
   * unknown token). The Worker then drops the session cookies and treats the visitor as signed out (index.tsx, session-rejected.ts).
   */
  sessionRejected: { reason: string } | null = null

  constructor(private env: Env, private customerToken?: string) {}

  /** Records a 401 to an authenticated call (only when a token was sent: a failed sign-in is not a rejected session). */
  private noteStatus(status: number, json: any, sent: boolean) {
    if (status === 401 && sent && !this.sessionRejected) this.sessionRejected = { reason: String(json?.error?.details?.reason ?? json?.details?.reason ?? "unauthorized") }
  }

  /** The shopper's IP, signed for Core, when the secret is configured (client-ip.ts). */
  private ipHeaders() {
    return signedClientIpHeaders(this.env.CLIENT_IP, this.env.SEDRA_STOREFRONT_IP_SECRET)
  }

  call(method: string, path: string, body?: unknown, opts: { auth?: boolean; publicCache?: boolean; anonymousIp?: boolean } = {}): Promise<any> {
    if (this.live && opts.publicCache) opts = { ...opts, publicCache: false }
    if (method !== "GET") {
      this.memo.clear()
      return this.fetch_(method, path, body, opts)
    }
    // Cached and live reads of the same path are separate memo entries (a live read must never get a cached answer).
    const m = `${opts.auth && this.customerToken ? "a" : "p"}:${opts.publicCache ? "c" : "l"}:${path}`
    let p = this.memo.get(m)
    if (!p) {
      p = this.fetch_(method, path, body, opts)
      this.memo.set(m, p)
    }
    return p
  }

  private async fetch_(method: string, path: string, body: unknown, opts: { auth?: boolean; publicCache?: boolean; anonymousIp?: boolean }) {
    const key = `${this.env.PUBLISHABLE_KEY}:${path}`
    // Public reads without an edge rule keep the isolate cache they had before.
    const isolateOnly = !!opts.publicCache && method === "GET" && !edgeRule(method, path, false)
    if (isolateOnly) {
      const hit = publicCache.get(key)
      if (hit && Date.now() - hit.at < PUBLIC_TTL_MS) return hit.value
    }
    const hasAuth = !!(opts.auth && this.customerToken)
    const r = await core(this.env, this.hints, path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(opts.anonymousIp ? {} : await this.ipHeaders()),
        "x-publishable-api-key": this.env.PUBLISHABLE_KEY,
        ...(hasAuth ? { authorization: `Bearer ${this.customerToken}` } : {}),
        ...(this.confirmation && method === "POST" && /\/(complete|payment-sessions)$/.test(path) ? { "x-sedra-checkout-confirmation": this.confirmation } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }, hasAuth || !opts.publicCache) // only reads marked public can ever be cached
    const json: any = r.json ?? {}
    this.noteStatus(r.status, json, hasAuth)
    if (!r.ok) throw new StoreApiError(r.status, json?.message ?? `HTTP ${r.status}`, json)
    if (isolateOnly) {
      if (publicCache.size > 500) publicCache.clear()
      publicCache.set(key, { at: Date.now(), value: json })
    }
    return json
  }

  /**
   * Live publication and suspension of the business, and a keyed version covering its commercial lock (Core's GET /store/sedra/storefront-state: `{ state, cache_version, live_version }`, no lock state), read once
   * per page view by the publication gate (publication-gate.ts), whether or not the HTML cache is on. Never cached at the edge or
   * in the isolate, never served stale on error (no edge rule), 2 s timeout, and sent WITHOUT the shopper's signed IP: it
   * runs once per page view, so it must not spend the shopper's per-IP tenant budget (many shoppers share one address
   * behind a carrier NAT). `stamp` asks Core for the catalog stamp too (only the HTML cache uses it). The per-request
   * memo in call() makes a second call in the same request free; nothing is kept across requests.
   * Throws on any failure, including an old Core without the route.
   */
  gate(stamp = true) {
    return this.call("GET", `/store/sedra/storefront-state${stamp ? "" : "?stamp=0"}`, undefined, { publicCache: false, anonymousIp: true }).then((r) => r.state)
  }
  tenant() {
    return this.call("GET", "/store/sedra/tenant", undefined, { publicCache: true }).then((r) => r.tenant)
  }
  /** Published website (or the draft, with a preview token). Never cached when previewing. */
  site(preview?: string, campaignPreview?: string) {
    const q = new URLSearchParams({ ...(preview ? { preview } : {}), ...(campaignPreview ? { campaign_preview: campaignPreview } : {}) }).toString()
    return this.call("GET", `/store/sedra/site${q ? `?${q}` : ""}`, undefined, { publicCache: !preview && !campaignPreview }).then((r) => r.site).catch(() => null)
  }
  categories() {
    return this.call("GET", "/store/sedra/categories", undefined, { publicCache: true }).then((r) => r.product_categories)
  }
  /**
   * Products: the catalog read (no stock fields) may be cached; availability (inventory_quantity, manage_inventory)
   * is always read live and uncached, in parallel, with the same filters, and merged in (withLiveStock).
   */
  async products(regionId: string, q: { q?: string; category_id?: string | string[]; order?: string; limit?: number; offset?: number; handle?: string; ids?: string[] } = {}) {
    const query = (fields: string) => {
      const p = new URLSearchParams({ region_id: regionId, limit: String(q.limit ?? 24), offset: String(q.offset ?? 0), fields })
      if (q.q) p.set("q", q.q)
      for (const cid of [q.category_id ?? []].flat()) p.append("category_id[]", cid)
      if (q.order) p.set("order", q.order)
      if (q.handle) p.set("handle", q.handle)
      for (const id of q.ids ?? []) p.append("id[]", id)
      return `/store/products?${p}`
    }
    const [catalog, stock] = await Promise.all([
      this.call("GET", query(CATALOG_FIELDS), undefined, { publicCache: true }),
      this.call("GET", query(STOCK_FIELDS)).catch(() => null),
    ])
    return withLiveStock(catalog, stock)
  }
  /**
   * Ids of the products matching `q` (Arabic and English, Arabic folded by Core), best first, optionally in one
   * category (D16 criterion 1). Core pages the ids (200 per call); the first SEARCH_READ_MAX are read, in parallel
   * after the first page. `truncated` is true when more matched than were read (or Core searched only part of a very
   * large catalog), so the page can say so. null when Core has no search route (older Core) or it fails: callers fall
   * back to Medusa's own `q` filter. Catalog data, so it may be cached.
   */
  async search(q: string, categoryId?: string): Promise<{ ids: string[]; count: number; truncated: boolean } | null> {
    const page = (offset: number) => {
      const p = new URLSearchParams({ limit: String(SEARCH_PAGE), offset: String(offset) })
      if (q) p.set("q", q)
      if (categoryId) p.set("category_id", categoryId)
      return this.call("GET", `/store/sedra/search?${p}`, undefined, { publicCache: true }).then((r) => (Array.isArray(r?.product_ids) ? r : null))
    }
    try {
      const first = await page(0)
      if (!first) return null
      const count = Number(first.count ?? first.product_ids.length)
      const offsets: number[] = []
      for (let o = SEARCH_PAGE; o < Math.min(count, SEARCH_READ_MAX); o += SEARCH_PAGE) offsets.push(o)
      const rest = await Promise.all(offsets.map(page))
      if (rest.some((r) => !r)) return null
      const ids = [...first.product_ids, ...rest.flatMap((r: any) => r.product_ids)].slice(0, SEARCH_READ_MAX) as string[]
      return { ids, count, truncated: count > ids.length || first.truncated === true }
    } catch {
      return null
    }
  }
  /** One page of the published catalog for the sitemap: handle and last change only, no stock, cached. */
  catalogPage(regionId: string, offset: number, limit: number): Promise<{ products: { handle: string; updated_at?: string }[]; count: number }> {
    const p = new URLSearchParams({ region_id: regionId, limit: String(limit), offset: String(offset), fields: "id,handle,updated_at", order: "-created_at" })
    return this.call("GET", `/store/products?${p}`, undefined, { publicCache: true }).then((r) => ({ products: (r.products ?? []).filter((x: any) => x?.handle), count: Number(r.count ?? 0) }))
  }
  /** How many products the store publishes (SFX-04). Catalog only, no stock fields, so it may be cached. */
  productCount(regionId: string) {
    const p = new URLSearchParams({ region_id: regionId, limit: "1", offset: "0", fields: "id" })
    return this.call("GET", `/store/products?${p}`, undefined, { publicCache: true }).then((r) => Number(r.count ?? r.products?.length ?? 0))
  }
  // ---- private, never cached ----
  cart(id: string) {
    return this.call("GET", `/store/carts/${id}?fields=*items,*items.variant,+items.thumbnail,*promotions,*shipping_methods,+shipping_address.*,total,subtotal,tax_total,shipping_total,discount_total,item_total,item_subtotal,shipping_subtotal,discount_subtotal,currency_code,email,metadata`, undefined, { auth: true }).then((r) => r.cart)
  }
  /** Recalculates the cart's tax lines in Core (and its payment amount), returning the cart as cart() does. */
  refreshTaxes(id: string) {
    return this.call("POST", `/store/carts/${id}/taxes?fields=*items,*items.variant,+items.thumbnail,*promotions,*shipping_methods,+shipping_address.*,total,subtotal,tax_total,shipping_total,discount_total,item_total,item_subtotal,shipping_subtotal,discount_subtotal,currency_code,email,metadata`, {}, { auth: true }).then((r) => r.cart)
  }

  /** Checkout authentication policy governing this cart (strictest business in it), for this shopper. null if unknown. */
  checkoutPolicy(cartId: string) {
    return this.call("GET", `/store/sedra/carts/${cartId}/checkout-policy`, undefined, { auth: true }).then((r) => (r.checkout ?? null) as CartCheckoutPolicy | null).catch(() => null)
  }
  createCart(regionId: string, email?: string) {
    return this.call("POST", "/store/carts", { region_id: regionId, ...(email ? { email } : {}) }, { auth: true }).then((r) => r.cart)
  }
  addItem(cartId: string, variantId: string, quantity: number) {
    return this.call("POST", `/store/carts/${cartId}/line-items`, { variant_id: variantId, quantity }, { auth: true })
  }
  updateItem(cartId: string, lineId: string, quantity: number) {
    return quantity > 0
      ? this.call("POST", `/store/carts/${cartId}/line-items/${lineId}`, { quantity }, { auth: true })
      : this.call("DELETE", `/store/carts/${cartId}/line-items/${lineId}`, undefined, { auth: true })
  }
  updateCart(cartId: string, body: unknown) {
    return this.call("POST", `/store/carts/${cartId}`, body, { auth: true })
  }
  applyPromo(cartId: string, code: string) {
    return this.call("POST", `/store/carts/${cartId}/promotions`, { promo_codes: [code] }, { auth: true })
  }
  shippingOptions(cartId: string) {
    return this.call("GET", `/store/shipping-options?cart_id=${cartId}`, undefined, { auth: true }).then((r) => r.shipping_options)
  }
  async placeOrder(cartId: string, optionId: string, scenario: string) {
    await this.call("POST", `/store/carts/${cartId}/shipping-methods`, { option_id: optionId }, { auth: true })
    const pc = await this.call("POST", "/store/payment-collections", { cart_id: cartId }, { auth: true })
    await this.call("POST", `/store/payment-collections/${pc.payment_collection.id}/payment-sessions`, { provider_id: "pp_sedra_sandbox", data: { scenario } }, { auth: true })
    return this.call("POST", `/store/carts/${cartId}/complete`, undefined, { auth: true })
  }
  /** Payment methods this business offers (Sedra sandbox plus its enabled gateway accounts). */
  paymentProviders() {
    return this.call("GET", "/store/sedra/payment-providers", undefined, { publicCache: true }).then((r) => (r.payment_providers ?? []) as { id: string; provider: string; name: string; mode: string }[]).catch(() => [])
  }
  /** Enabled delivery options and pickup points (public, cached briefly): for display only. */
  deliveryOptions() {
    return this.call("GET", "/store/sedra/delivery-options", undefined, { publicCache: true }).then((r) => (r.options ?? []) as any[]).catch(() => [] as any[])
  }
  /**
   * The same options read live from Core (no edge cache, no stale fallback), for decisions at checkout: an option the
   * business just disabled must not stay selectable. Throws when Core cannot answer.
   */
  deliveryOptionsLive() {
    return this.call("GET", "/store/sedra/delivery-options").then((r) => (r.options ?? []) as any[])
  }
  /** The Sedra Verified Business badge, computed live by Core (public, cached briefly). Null when unavailable. */
  verification() {
    return this.call("GET", "/store/sedra/verification", undefined, { publicCache: true }).then((r) => r.verification ?? null).catch(() => null)
  }
  /** Services customers can book online (empty when the store takes no bookings). */
  bookingServices() {
    return this.call("GET", "/store/sedra/booking/services").then((r) => (r.services ?? []) as any[]).catch(() => [] as any[])
  }
  /** Offline methods the business enabled (cash on delivery, cash at pickup, bank transfer, card on delivery). */
  offlineMethods() {
    return this.call("GET", "/store/sedra/payment-providers", undefined, { publicCache: true }).then((r) => (r.offline_methods ?? []) as OfflineMethod[]).catch(() => [] as OfflineMethod[])
  }
  /** Offline checkout: the order is placed unpaid; the business records the payment when it is received. */
  async placeOfflineOrder(cartId: string, optionId: string, method: string) {
    await this.call("POST", `/store/carts/${cartId}/shipping-methods`, { option_id: optionId }, { auth: true })
    const pc = await this.call("POST", "/store/payment-collections", { cart_id: cartId }, { auth: true })
    await this.call("POST", `/store/payment-collections/${pc.payment_collection.id}/payment-sessions`, { provider_id: "pp_offline_sedra", data: { method } }, { auth: true })
    return this.call("POST", `/store/carts/${cartId}/complete`, undefined, { auth: true })
  }
  /** Gateway checkout: sets delivery, opens a payment session and returns the provider's payment page. */
  async startGatewayPayment(cartId: string, optionId: string, providerId: string, returnUrl: string, email?: string) {
    await this.call("POST", `/store/carts/${cartId}/shipping-methods`, { option_id: optionId }, { auth: true })
    const pc = await this.call("POST", "/store/payment-collections", { cart_id: cartId }, { auth: true })
    const r = await this.call("POST", `/store/payment-collections/${pc.payment_collection.id}/payment-sessions`, { provider_id: providerId, data: { return_url: returnUrl, email } }, { auth: true })
    const s = (r.payment_collection?.payment_sessions ?? []).find((x: any) => x.provider_id === providerId)
    return s?.data?.redirect_url as string | undefined
  }
  /** Whether Core completed the cart (an order exists for it). Private, never cached. */
  cartStatus(cartId: string) {
    return this.call("GET", `/store/carts/${cartId}?fields=id,completed_at`, undefined, { auth: true }).then((r) => r.cart as { id: string; completed_at?: string | null })
  }
  completeCart(cartId: string) {
    return this.call("POST", `/store/carts/${cartId}/complete`, undefined, { auth: true })
  }
  order(id: string) {
    return this.call("GET", `/store/orders/${id}?fields=id,display_id,status,currency_code,total,subtotal,tax_total,shipping_total,discount_total,item_subtotal,shipping_subtotal,discount_subtotal,email,created_at,payment_status,*items,*shipping_methods,shipping_address.*`, undefined, { auth: true }).then((r) => r.order)
  }
  myOrders() {
    return this.call("GET", "/store/sedra/orders", undefined, { auth: true }).then((r) => r.orders)
  }
  async login(email: string, password: string) {
    const r = await this.call("POST", "/auth/customer/emailpass", { email, password })
    return r.token as string
  }
  async register(email: string, password: string, first_name: string, last_name: string) {
    const r = await this.call("POST", "/auth/customer/emailpass/register", { email, password })
    const s = new Store(this.env, r.token)
    await s.call("POST", "/store/customers", { email, first_name, last_name }, { auth: true })
    return this.login(email, password)
  }
  /** Sedra customer account API (/sedra/customer/*): this store's view (publishable key) or the central one (no key). */
  async customer(method: string, path: string, body?: unknown, opts: { central?: boolean; headers?: Record<string, string> } = {}) {
    // A write can change what later reads in this request return (cart, wishlist, account).
    if (method !== "GET") this.memo.clear()
    // Sign-in starts and public reads need no session: an old token must never make a new sign-in fail.
    const token = PUBLIC_CUSTOMER_PATHS.test(path) ? undefined : this.customerToken
    const r = await core(this.env, this.hints, `/sedra/customer${path}`, {
      method,
      headers: { "content-type": "application/json", ...(await this.ipHeaders()), ...(!opts.central && this.env.PUBLISHABLE_KEY ? { "x-publishable-api-key": this.env.PUBLISHABLE_KEY } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(opts.headers ?? {}) },
      body: body ? JSON.stringify(body) : undefined,
    }, true)
    const json: any = r.json ?? {}
    this.noteStatus(r.status, json, !!token)
    if (!r.ok) throw new StoreApiError(r.status, json?.error?.user_message?.en ?? json?.error?.message ?? `HTTP ${r.status}`, json)
    return json
  }
  /** D15 criterion 8: Core revalidates the cart (prices, discounts, tax, delivery, stock) and issues the confirmation to show and send back. */
  checkoutConfirmation(cartId: string) {
    return this.call("POST", `/store/sedra/carts/${cartId}/checkout-confirmation`, {}, { auth: true }).then((r) => r.confirmation as CheckoutConfirmation)
  }
  /**
   * Sign-out everywhere: asks Core to end ALL of this customer's sessions (every device, every store, custom domains, copied tokens).
   * Core takes the customer from the token only. Throws StoreApiError; callers sign out locally whatever happens (revokeSessionsBestEffort).
   */
  revokeSessions() {
    return this.customer("POST", "/account/sessions/revoke", {}, { central: true })
  }
  /** A refreshed session token (Core keeps the real sign-in time; refused 90 days after it). */
  refreshToken() {
    return this.call("POST", "/auth/token/refresh", undefined, { auth: true }).then((r) => (r?.token as string | undefined) ?? null)
  }
  /** Moves a guest cart to the signed-in customer (Medusa store route). */
  attachCart(cartId: string) {
    return this.call("POST", `/store/carts/${cartId}/customer`, {}, { auth: true }).catch(() => null)
  }
  addLineItems(cartId: string, items: { variant_id: string; quantity: number }[]) {
    return Promise.all(items.map((i) => this.call("POST", `/store/carts/${cartId}/line-items`, i, { auth: true }).catch(() => null)))
  }
  exchangeHandoff(code: string, verifier: string, host: string) {
    return this.call("POST", "/store/sedra/auth/handoff/exchange", { code, code_verifier: verifier, host })
  }
  linkCustomer() {
    return this.call("POST", "/store/sedra/customers/link", undefined, { auth: true })
  }
}

export type CheckoutConfirmation = {
  token: string; expires_in: number; total: string; currency_code: string; can_confirm: boolean
  snapshot?: { total: string; subtotal: string; discount_total: string; tax_total: string; shipping_total: string; currency_code: string; unavailable?: { line_id: string }[] }
}

export type OfflineMethod = {
  id: string; provider_id: string; method: string; applies_to: "delivery" | "pickup" | "any"; name: string; name_en: string; name_ar: string
  instructions_en: string | null; instructions_ar: string | null
  bank: { bank_name: string; account_name: string; iban: string; swift?: string | null; reference_instructions_en?: string | null; reference_instructions_ar?: string | null } | null
}
