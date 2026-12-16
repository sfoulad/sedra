/**
 * Redirect targets from the request (`?next=`, form `next` / `back`) stay on the site. Offline: the Worker is
 * bundled with esbuild and called directly; the backend is a stubbed fetch.
 *   node --test test/redirects.test.mjs
 */
import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { build } from "esbuild"

const ORIGIN = "https://store.test"
const ENV = { MEDUSA_URL: "http://backend.test", PUBLISHABLE_KEY: "pk_test" }
const ADDRESS_ENV = { ...ENV, PUBLISHABLE_KEY: "", ROOT_HOST: "sedra.one" }

// Hostile values: each must land on the fallback, never off the site.
const HOSTILE = {
  "backslash": "/\\evil.example",
  "encoded backslash": "/%5Cevil.example",
  "protocol-relative": "//evil.example",
  "encoded slashes": "/%2F%2Fevil.example",
  "absolute URL": "https://evil.example/",
  "double backslash": "\\\\evil.example",
  "tab injection": "/\t/evil.example",
  "newline injection": "/\n/evil.example",
  "dot segment collapse": "/.//evil.example",
}

let dir, worker
const realFetch = globalThis.fetch

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "storefront-test-"))
  const out = join(dir, "worker.mjs")
  await build({
    entryPoints: [fileURLToPath(new URL("../src/index.tsx", import.meta.url))],
    bundle: true, format: "esm", platform: "neutral", target: "es2022", external: ["node:*"], outfile: out, logLevel: "silent",
    jsx: "automatic", jsxImportSource: "hono/jsx", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"],
  })
  worker = (await import(pathToFileURL(out).href)).default
  // Backend stub: just enough for the routes under test.
  globalThis.fetch = async (input) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    const json = (b) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } })
    if (u.pathname === "/store/sedra/tenant") return json({ tenant: { name: "Test", default_locale: "en", region_id: "reg_1", currency_code: "bhd" } })
    if (u.pathname === "/store/sedra/site") return json({ site: null })
    if (u.pathname === "/store/sedra/storefront-state") return json({ state: { state: "live", can_transact: true, cache_version: null, live_version: "lv" } })
    if (u.pathname === "/sedra/customer/auth/email/verify") return json({ token: "tok_test" })
    if (u.pathname === "/auth/customer/emailpass/register" || u.pathname === "/auth/customer/emailpass") return json({ token: "tok_test" })
    if (u.pathname === "/sedra/sites/resolve") return json(u.searchParams.get("address") === "shop" ? { publishable_key: "pk_shop", address: "shop", redirect_to: null } : null)
    return json({})
  }
})

after(() => {
  globalThis.fetch = realFetch
  if (dir) rmSync(dir, { recursive: true, force: true })
})

const call = async (path, { env = ENV, origin = ORIGIN, method = "GET", form, cookie } = {}) => {
  const headers = {}
  if (form) headers["content-type"] = "application/x-www-form-urlencoded"
  if (cookie) headers.cookie = cookie
  const res = await worker.fetch(new Request(origin + path, { method, headers, body: form ? new URLSearchParams(form) : undefined, redirect: "manual" }), env, {})
  return { status: res.status, location: res.headers.get("location") }
}

/** Where a browser would actually go for this Location. */
const lands = (location, origin = ORIGIN) => new URL(location, origin + "/")

const offSite = (location, origin = ORIGIN) => lands(location, origin).origin !== origin

test("language switch: hostile next goes home", async () => {
  for (const [name, v] of Object.entries(HOSTILE)) {
    const r = await call(`/lang/en?next=${encodeURIComponent(v)}`)
    assert.equal(r.status, 302, name)
    assert.equal(r.location, "/", `${name}: ${JSON.stringify(r.location)}`)
    assert.ok(!offSite(r.location), name)
  }
})

test("language switch: raw /\\host and /%5Chost in the query string go home", async () => {
  for (const q of ["/\\evil.example", "/%5Cevil.example", "/%5cevil.example"]) {
    const r = await call(`/lang/en?next=${q}`)
    assert.equal(r.location, "/", q)
  }
})

test("language switch: a local path still works and drops the lang parameter", async () => {
  assert.equal((await call(`/lang/ar?next=${encodeURIComponent("/products?x=1")}`)).location, "/products?x=1")
  assert.equal((await call(`/lang/ar?next=${encodeURIComponent("/products?lang=en&x=1")}`)).location, "/products?x=1")
  assert.equal((await call("/lang/ar")).location, "/")
})

test("email sign-in: hostile next goes to My account", async () => {
  for (const [name, v] of Object.entries(HOSTILE)) {
    const r = await call("/account/email/verify", { method: "POST", form: { email: "a@b.test", code: "123456", next: v } })
    assert.equal(r.status, 303, name)
    assert.equal(r.location, "/account", `${name}: ${JSON.stringify(r.location)}`)
  }
})

test("email sign-in: a local next still works", async () => {
  const r = await call("/account/email/verify", { method: "POST", form: { email: "a@b.test", code: "123456", next: "/products?x=1" } })
  assert.equal(r.location, "/products?x=1")
})

test("wishlist: hostile back goes to the wishlist, signed in or not", async () => {
  for (const [name, v] of Object.entries(HOSTILE)) {
    const r = await call("/account/wishlist", { method: "POST", form: { product_id: "prod_1", back: v }, cookie: "fos_ct=tok_test" })
    assert.equal(r.location, "/account/wishlist", `${name}: ${JSON.stringify(r.location)}`)
    const anon = await call("/account/wishlist", { method: "POST", form: { product_id: "prod_1", back: v } })
    assert.equal(anon.location, `/account/login?next=${encodeURIComponent("/account/wishlist")}`, name)
  }
})

test("wishlist: a local back still works", async () => {
  const r = await call("/account/wishlist", { method: "POST", form: { product_id: "prod_1", back: "/products?x=1" }, cookie: "fos_ct=tok_test" })
  assert.equal(r.location, "/products?x=1")
})

test("store under sedra.one/<address>: redirects stay under the address", async () => {
  const o = "https://sedra.one"
  for (const [name, v] of Object.entries(HOSTILE)) {
    const r = await call(`/shop/lang/en?next=${encodeURIComponent(v)}`, { env: ADDRESS_ENV, origin: o })
    assert.equal(r.location, "/shop", `${name}: ${JSON.stringify(r.location)}`)
  }
  assert.equal((await call(`/shop/lang/en?next=${encodeURIComponent("/products?x=1")}`, { env: ADDRESS_ENV, origin: o })).location, "/shop/products?x=1")
})

test("central account: next stays under /account", async () => {
  const o = "https://sedra.one"
  for (const [name, v] of Object.entries({ ...HOSTILE, "other path": "/shop/products" })) {
    const r = await call("/account/signin/email/verify", { env: ADDRESS_ENV, origin: o, method: "POST", form: { email: "a@b.test", code: "123456", next: v } })
    assert.equal(r.location, "/account", `${name}: ${JSON.stringify(r.location)}`)
  }
  const ok = await call("/account/signin/email/verify", { env: ADDRESS_ENV, origin: o, method: "POST", form: { email: "a@b.test", code: "123456", next: "/account/orders?x=1" } })
  assert.equal(ok.location, "/account/orders?x=1")
})

test("password registration: next returns to checkout; hostile next goes to My account", async () => {
  const form = { email: "a@b.test", password: "password123", first_name: "A", last_name: "B" }
  assert.equal((await call("/account/register", { method: "POST", form: { ...form, next: "/checkout" } })).location, "/checkout")
  assert.equal((await call("/account/register", { method: "POST", form })).location, "/account")
  for (const [name, v] of Object.entries(HOSTILE)) {
    const r = await call("/account/register", { method: "POST", form: { ...form, next: v } })
    assert.equal(r.status, 303, name)
    assert.equal(r.location, "/account", `${name}: ${JSON.stringify(r.location)}`)
    assert.ok(!offSite(r.location), name)
  }
})

test("password registration page: carries a safe next only", async () => {
  const page = async (q) => (await worker.fetch(new Request(`${ORIGIN}/account/register${q}`), ENV, {})).text()
  assert.match(await page("?next=%2Fcheckout"), /<input type="hidden" name="next" value="\/checkout"\/?>/)
  for (const [name, v] of Object.entries(HOSTILE)) assert.doesNotMatch(await page(`?next=${encodeURIComponent(v)}`), /name="next"/, name)
})
