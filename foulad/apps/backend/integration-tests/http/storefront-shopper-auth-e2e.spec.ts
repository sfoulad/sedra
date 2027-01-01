import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import crypto from "node:crypto"
import jwt from "jsonwebtoken"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { pgCounterStore, setCounterStoreForTests } from "../../src/lib/foulad/shopper-phone/counters"
import { setIdentityToolkitTransportForTests } from "../../src/lib/foulad/shopper-phone/identity-toolkit"
import { setAppCheckVerifierForTests } from "../../src/lib/foulad/shopper-phone/app-check"
import { setFirebaseTokenVerifierForTests } from "../../src/lib/foulad/shopper-phone/flow"
import { updatePhoneSmsSettings } from "../../src/lib/foulad/shopper-phone/settings"

jest.setTimeout(240 * 1000)

// Google's and Apple's signing keys, replaced by a key made here. Core's own token verification still runs.
jest.mock("jwks-rsa", () => () => ({ getSigningKey: (_kid: string, cb: any) => cb(null, { getPublicKey: () => (globalThis as any).__providerPublicKey }) }))
const providerKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } })
;(globalThis as any).__providerPublicKey = providerKey.publicKey
const appleClientKey = crypto.generateKeyPairSync("ec", { namedCurve: "P-256", publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } }).privateKey

/**
 * The shopper's journey through the real storefront Worker against real Core (no fixture backend): cart, checkout refused
 * to a guest, phone sign-in on the central account (first time = registration), the one-time handoff back to the store,
 * checkout while signed in, the order, the kept session and sign-out. Only Google's services are fakes; no SMS is sent.
 * The Worker is bundled with esbuild from apps/storefront. Without that app's dependencies the suite is skipped on a
 * developer machine; in CI (the backend-integration job installs them) it runs and fails instead of skipping.
 */
const STOREFRONT = resolve(__dirname, "../../../storefront")
const esbuildPath = join(STOREFRONT, "node_modules/esbuild")
const runner = process.env.CI || (existsSync(esbuildPath) && existsSync(join(STOREFRONT, "node_modules/hono"))) ? describe : describe.skip

const IP_SECRET = "s".repeat(40)
const LIVE = { FIREBASE_WEB_API_KEY: "public-web-key", FIREBASE_PROJECT_ID: "proj", FIREBASE_PROJECT_NUMBER: "123456789", CUSTOMER_PHONE_SIGNIN: "1", FIREBASE_AUTH_SERVER_API_KEY: "server-key", SEDRA_PHONE_PRODUCTION: "1", SEDRA_PHONE_RECAPTCHA_SITE_KEY: "site-key", FIREBASE_APP_CHECK_APP_IDS: "1:123456789:web:abc", SEDRA_STOREFRONT_IP_SECRET: IP_SECRET, SEDRA_PHONE_APP_CHECK: "required", CUSTOMER_GOOGLE_CLIENT_ID: "google-client", CUSTOMER_GOOGLE_CLIENT_SECRET: "google-secret", GOOGLE_AUDIENCES: "google-client", CUSTOMER_APPLE_SERVICES_ID: "one.sedra.signin", APPLE_AUDIENCES: "one.sedra.signin", APPLE_TEAM_ID: "TEAM000000", CUSTOMER_APPLE_KEY_ID: "KEY0000000", CUSTOMER_APPLE_PRIVATE_KEY: appleClientKey }
const APP_CHECK = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.e30.sig`
const STORE = "https://shop.example.com"
const HUB = "https://sedra.one"

runner("storefront shopper authentication end to end", () => {
  medusaIntegrationTestRunner({
    dbName: process.env.SEDRA_IT_DB_NAME || undefined,
    env: {},
    testSuite: ({ api, getContainer }) => {
      let worker: any
      let outDir: string
      let lastPhone = ""
      let storeEnv: any
      let hubEnv: any
      let variantId: string
      let pickupId: string
      const keep = { ...process.env }

      beforeAll(async () => {
        setCounterStoreForTests(pgCounterStore)
        setAppCheckVerifierForTests(async () => ({ sub: "1:123456789:web:abc" }))
        setIdentityToolkitTransportForTests(async (url, init) => {
          if (init.headers["X-Goog-Api-Key"] !== "server-key") return { status: 403, json: async () => ({ error: { code: 403, message: "Requests to this API identitytoolkit method are blocked.", status: "PERMISSION_DENIED", details: [{ reason: "API_KEY_SERVICE_BLOCKED" }] } }) }
          if (url.endsWith("/assessments")) return { status: 200, json: async () => ({ tokenProperties: { valid: true, action: "sedra_phone_start", hostname: "sedra.one" }, riskAnalysis: { score: 0.9 } }) }
          if (url.endsWith("accounts:signInWithPhoneNumber")) return { status: 200, json: async () => ({ idToken: `fb-token-${Math.random()}`, phoneNumber: lastPhone }) }
          return { status: 200, json: async () => ({ sessionInfo: `s-${Math.random()}` }) }
        })
        setFirebaseTokenVerifierForTests(async () => ({ subject: `fb-${lastPhone}`, phone: lastPhone }))
        outDir = mkdtempSync(join(tmpdir(), "storefront-e2e-"))
        const out = join(outDir, "worker.js")
        await require(esbuildPath).build({ entryPoints: [join(STOREFRONT, "src/index.tsx")], bundle: true, format: "cjs", platform: "neutral", target: "es2022", outfile: out, logLevel: "silent", external: ["node:*", "async_hooks"], jsx: "automatic", jsxImportSource: "hono/jsx", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"] })
        worker = require(out).default
      })
      afterAll(() => {
        setCounterStoreForTests(null); setAppCheckVerifierForTests(null); setIdentityToolkitTransportForTests(null); setFirebaseTokenVerifierForTests(null)
        rmSync(outDir, { recursive: true, force: true })
      })

      beforeEach(async () => {
        const c = getContainer()
        delete process.env.SEDRA_CUSTOMER_AUTH_V2
        Object.assign(process.env, LIVE)
        await updatePhoneSmsSettings(c, "it-admin", { sms_enabled: true, daily_limit: 25, monthly_limit: 100, burst_limit: 100, unattributed_per_hour: 100, assessments_per_day: 100, assessments_unattributed_per_day: 50, per_ip_hour: 100, per_ip_day: 1000, assessments_per_ip_hour: 100, assessments_per_ip_day: 1000 }, "it")
        const shop = await provisionTenant(c, { handle: "authshop", name: "Auth Shop", settings: { test_business: true } })
        await c.resolve(WEBSITE_MODULE).createDomains({ tenant_id: shop.tenant.id, hostname: "shop.example.com", kind: "custom", status: "active", verification_token: "it", is_primary: true })
        const keyRow = await (c.resolve(Modules.API_KEY) as any).retrieveApiKey(shop.publishable_key).catch(() => null)
        const owner = { type: "user" as const, id: "user_it_auth_owner", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "owner" as const } }
        const p = (await invoke(c, owner, { capability: "catalog.products.create", tenant: shop.tenant.id, input: { title: "Auth Mug", status: "published", variants: [{ price: 3.5, initial_stock: 5 }] }, idempotency_key: `it-auth-${Date.now()}` }, { channel: "app" })) as any
        const { data: [prod] } = await c.resolve("query").graph({ entity: "product", fields: ["variants.id"], filters: { id: p.data.id } })
        variantId = (prod as any).variants[0].id
        const { listOptions } = require("../../src/lib/foulad/capabilities/delivery")
        pickupId = (await listOptions({ container: c, tenantId: shop.tenant.id, vendorId: null, actor: null })).find((o: any) => o.name === "Pickup").id
        const core = String(api.defaults.baseURL).replace(/\/$/, "")
        const shared = { MEDUSA_URL: core, EDGE_CACHE: "0", SEDRA_STOREFRONT_IP_SECRET: IP_SECRET, FIREBASE_WEB_API_KEY: "public-web-key", FIREBASE_WEB_APP_ID: "1:123456789:web:abc", FIREBASE_PROJECT_ID: "proj", FIREBASE_APP_CHECK_SITE_KEY: "app-check-site-key" }
        storeEnv = { ...shared, PUBLISHABLE_KEY: keyRow?.token ?? shop.publishable_key }
        hubEnv = { ...shared, PUBLISHABLE_KEY: "", ROOT_HOST: "sedra.one" }
      })
      afterEach(() => { process.env = { ...keep } })

      /** One browser: cookies per host and path, redirects followed by hand so every hop is asserted. */
      const browser = () => {
        const jar = new Map<string, { host: string; path: string; name: string; value: string }>()
        const go = async (url: string, form?: Record<string, string>) => {
          const u = new URL(url)
          const cookie = [...jar.values()].filter((k) => k.host === u.hostname && u.pathname.startsWith(k.path)).map((k) => `${k.name}=${k.value}`).join("; ")
          const headers: Record<string, string> = { "cf-connecting-ip": "203.0.113.7", ...(cookie ? { cookie } : {}) }
          if (form) Object.assign(headers, { "content-type": "application/x-www-form-urlencoded", origin: u.origin })
          const res: Response = await worker.fetch(new Request(url, { method: form ? "POST" : "GET", headers, body: form ? new URLSearchParams(form).toString() : undefined, redirect: "manual" }), u.hostname === "sedra.one" ? hubEnv : storeEnv, {})
          for (const line of (res.headers as any).getSetCookie() as string[]) {
            const [pair, ...attrs] = line.split(";").map((x) => x.trim())
            const name = pair.slice(0, pair.indexOf("=")), value = pair.slice(pair.indexOf("=") + 1)
            const path = attrs.find((a) => /^path=/i.test(a))?.slice(5) ?? "/"
            const gone = !value || attrs.some((a) => /^max-age=0$/i.test(a))
            if (gone) jar.delete(`${u.hostname}|${path}|${name}`)
            else jar.set(`${u.hostname}|${path}|${name}`, { host: u.hostname, path, name, value })
          }
          const loc = res.headers.get("location")
          return { status: res.status, location: loc ? new URL(loc, url).toString() : null, html: await res.text() }
        }
        return { go, has: (name: string) => [...jar.values()].some((k) => k.name === name) }
      }
      const hidden = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1]
      const lapse = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update foulad_sms_counter set window_end = now() - interval '1 second' where key like '%:cool:%'`)

      /** Core counts a sign-in in the same second as a sign-out as before it, so a person's next sign-in is a second later. */
      const afterSignOut = () => new Promise((r) => setTimeout(r, 1100))

      /** Plays Google or Apple: reads Core's authorisation URL, answers the code exchange and returns to Core's callback. */
      const viaProvider = async (b: ReturnType<typeof browser>, provider: "google" | "apple", subject: string, next: string) => {
        const via = await b.go(`${STORE}/account/via/${provider}?next=${encodeURIComponent(next)}`)
        expect(via.location).toContain(`${HUB}/account/authorize?host=shop.example.com`)
        const authorize = await b.go(via.location!)
        expect(authorize.location).toContain(`${HUB}/account/signin/via/${provider}?next=`)
        const start = await b.go(authorize.location!)
        const core = String(api.defaults.baseURL).replace(/\/$/, "")
        expect(start.location).toContain(`${core}/sedra/customer/auth/${provider}/start?return_to=`)
        const toProvider = await fetch(start.location!, { redirect: "manual" })
        expect(toProvider.status).toBe(302)
        const authUrl = new URL(toProvider.headers.get("location")!)
        const idToken = jwt.sign({ sub: subject, email: `${subject}@${provider === "google" ? "gmail.com" : "privaterelay.appleid.com"}`, email_verified: true, nonce: authUrl.searchParams.get("nonce") }, providerKey.privateKey, { algorithm: "RS256", keyid: "it", issuer: provider === "google" ? "https://accounts.google.com" : "https://appleid.apple.com", audience: authUrl.searchParams.get("client_id")!, expiresIn: 300 })
        const realFetch = globalThis.fetch
        const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => (/^https:\/\/(oauth2\.googleapis\.com\/token|appleid\.apple\.com\/auth\/token)$/.test(String(input)) ? new Response(JSON.stringify({ id_token: idToken }), { headers: { "content-type": "application/json" } }) : realFetch(input, init)))
        const state = authUrl.searchParams.get("state")!
        const done = provider === "google"
          ? await realFetch(`${core}/sedra/customer/auth/google/callback?code=it-code&state=${state}`, { redirect: "manual" })
          : await realFetch(`${core}/sedra/customer/auth/apple/callback`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://appleid.apple.com" }, body: new URLSearchParams({ code: "it-code", state }).toString() })
        spy.mockRestore()
        expect(done.status).toBe(303)
        expect(done.headers.get("location")).toContain(`${HUB}/account/signin/complete?code=`)
        const complete = await b.go(done.headers.get("location")!)
        expect(complete.location).toContain(`${HUB}/account/authorize?`)
        const back = await b.go(complete.location!)
        expect(back.location).toContain(`${STORE}/account/sso?code=`)
        return (await b.go(back.location!)).location
      }

      /** From the store's sign-in link to being back on the store: every hop of the central sign-in and the handoff. */
      const signIn = async (b: ReturnType<typeof browser>, phone: string, next: string) => {
        lastPhone = phone
        await lapse()
        const via = await b.go(`${STORE}/account/login?next=${encodeURIComponent(next)}`)
        expect([via.status, via.location]).toEqual([303, `${STORE}/account/via/phone?next=${encodeURIComponent(next)}`])
        const toHub = await b.go(via.location!)
        expect(toHub.location).toContain(`${HUB}/account/authorize?host=shop.example.com`)
        const authorize = await b.go(toHub.location!)
        expect(authorize.location).toContain(`${HUB}/account/signin/phone?next=`)
        const entry = await b.go(authorize.location!)
        expect(entry.status).toBe(200)
        expect(entry.html).toContain('id="phone-cfg"')
        const self = hidden(entry.html, "next")!.replace(/&amp;/g, "&")
        const sent = await b.go(`${HUB}/account/signin/phone`, { phone, country: "BH", next: self, recaptcha_token: "recaptcha-token-xxxxxxxx", assessment_token: "recaptcha-assessment-xxxxxxxx", app_check: APP_CHECK })
        expect([sent.status, sent.location]).toEqual([303, `${HUB}/account/signin/phone/code`])
        const verified = await b.go(`${HUB}/account/signin/phone/verify`, { code: "123456" })
        expect(verified.status).toBe(303)
        expect(verified.location).toContain("/account/authorize?")
        const back = await b.go(verified.location!)
        expect(back.location).toContain(`${STORE}/account/sso?code=`)
        const sso = await b.go(back.location!)
        expect(sso.status).toBe(303)
        return sso.location!
      }

      it.each(["google", "apple"] as const)("registers and signs in with %s through the central account, back to a signed-in checkout", async (provider) => {
        const b = browser()
        await b.go(`${STORE}/cart/add`, { variant_id: variantId, quantity: "1" })
        expect((await b.go(`${STORE}/checkout`)).html).toContain(`/account/via/${provider}?next=%2Fcheckout`)
        expect(await viaProvider(b, provider, `sub-${provider}-1`, "/checkout")).toBe(`${STORE}/checkout`)
        expect(b.has("fos_ct")).toBe(true)
        const checkout = await b.go(`${STORE}/checkout`)
        expect(checkout.html).toContain('action="/checkout/details"')
        const customers = () => getContainer().resolve(Modules.CUSTOMER).listCustomers({})
        const before = (await customers()).length
        await b.go(`${STORE}/account/logout`, {})
        await afterSignOut()
        expect(await viaProvider(b, provider, `sub-${provider}-1`, "/account/orders")).toBe(`${STORE}/account/orders`)
        expect((await customers()).length).toBe(before)
      })

      it("registers by phone, checks out signed in, keeps the session, signs out and signs in again to the same account", async () => {
        const b = browser()
        const added = await b.go(`${STORE}/cart/add`, { variant_id: variantId, quantity: "1" })
        expect(added.status).toBeLessThan(400)
        expect(b.has("fos_cart")).toBe(true)
        const guest = await b.go(`${STORE}/checkout`)
        expect(guest.html).toContain("/account/via/phone?next=%2Fcheckout")
        expect(guest.html).not.toContain('action="/checkout/complete"')

        expect(await signIn(b, "+97336007001", "/checkout")).toBe(`${STORE}/checkout`)
        expect(b.has("fos_ct")).toBe(true)
        // A phone account has no email yet: the field is empty for the shopper to fill, never Core's internal placeholder address.
        const details = await b.go(`${STORE}/checkout`)
        expect(details.html).toContain('name="email"')
        expect(details.html).not.toContain(".invalid")

        expect((await b.go(`${STORE}/checkout/details`, { name: "Sara Ali", email: "sara@sedra-it.invalid", phone: "36007001", mode: "pickup" })).location).toBe(`${STORE}/checkout`)
        expect((await b.go(`${STORE}/checkout/address`, { option_id: pickupId })).location).toBe(`${STORE}/checkout`)
        expect((await b.go(`${STORE}/checkout/payment`, { provider: "sandbox:success" })).location).toBe(`${STORE}/checkout`)
        const review = await b.go(`${STORE}/checkout`)
        const token = hidden(review.html, "confirmation_token")
        expect(token).toBeTruthy()
        const placed = await b.go(`${STORE}/checkout/complete`, { option_id: pickupId, provider: "sandbox:success", confirmation_token: token! })
        expect(placed.location).toContain(`${STORE}/order/`)
        const orderId = placed.location!.split("/order/")[1]

        const orders = await b.go(`${STORE}/account/orders`)
        expect(orders.status).toBe(200)
        expect(orders.html).toContain(orderId)
        expect((await b.go(`${HUB}/account`)).status).toBe(200)

        expect((await b.go(`${STORE}/account/logout`, {})).status).toBe(303)
        expect(b.has("fos_ct")).toBe(false)
        expect((await b.go(`${STORE}/account/orders`)).location).toContain("/account/login")
        await afterSignOut()

        expect(await signIn(b, "+97336007001", "/account/orders")).toBe(`${STORE}/account/orders`)
        expect((await b.go(`${STORE}/account/orders`)).html).toContain(orderId)
      })
    },
  })
})
