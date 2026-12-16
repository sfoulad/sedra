/**
 * Custom domains on the sites Worker (HOST_ROUTING=1): a hostname is served only for the business Core says owns it AND
 * only while the domain is active. Offline: the Worker is bundled with esbuild and Core is a stubbed fetch.
 *   node --test test/unit/custom-domain-routing.test.mjs
 */
import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { build } from "esbuild"
import { keyForHost } from "../../src/host-routing.ts"

const ENV = { MEDUSA_URL: "http://backend.test", PUBLISHABLE_KEY: "", HOST_ROUTING: "1", ROOT_HOST: "sedra.one" }
const realFetch = globalThis.fetch
let dir, file, gen = 0

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "storefront-domains-test-"))
  file = join(dir, "worker.mjs")
  await build({
    entryPoints: [fileURLToPath(new URL("../../src/index.tsx", import.meta.url))],
    bundle: true, format: "esm", platform: "neutral", target: "es2022", external: ["node:*"], outfile: file, logLevel: "silent",
    jsx: "automatic", jsxImportSource: "hono/jsx", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"],
  })
  globalThis.HTMLRewriter = class { on() { return this } transform(r) { return r } }
  globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } }
})
after(() => { globalThis.fetch = realFetch; delete globalThis.caches; if (dir) rmSync(dir, { recursive: true, force: true }) })

const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } })

/** Core stub: /sedra/sites/resolve answers per host from `domains`; every other call is recorded with its publishable key. */
function core(domains) {
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    calls.push({ path: u.pathname, pk: (init.headers ?? {})["x-publishable-api-key"] ?? "" })
    if (u.pathname === "/sedra/sites/resolve") {
      const host = u.searchParams.get("host")
      const d = domains[host]
      return d ? json(d) : json({ error: { message: "Unknown hostname" } }, 404)
    }
    return json({})
  }
  return calls
}
const answer = (host, key, kind, status) => ({ host, business: "b", publishable_key: key, primary_host: host, domain_kind: kind, domain_status: status })
async function visit(host) {
  const w = (await import(pathToFileURL(file).href + "?g=" + gen++)).default
  const waits = []
  const res = await w.fetch(new Request(`https://${host}/`), ENV, { waitUntil: (p) => waits.push(p), passThroughOnException() {} })
  const body = await res.text()
  await Promise.allSettled(waits)
  return { res, body }
}
const served = (calls, pk) => calls.some((c) => c.pk === pk)

test("an active custom domain is served with its own business key", async () => {
  const calls = core({ "www.shop-a.com": answer("www.shop-a.com", "pk_a", "custom", "active") })
  const { res } = await visit("www.shop-a.com")
  assert.notEqual(res.status, 404)
  assert.ok(served(calls, "pk_a"))
})

test("an unverified, provisioning or failed custom domain is never served, even if Core answers", async () => {
  for (const status of ["pending_verification", "verified", "provisioning", "failed", "removed"]) {
    const calls = core({ "www.shop-b.com": answer("www.shop-b.com", "pk_b", "custom", status) })
    const { res, body } = await visit("www.shop-b.com")
    assert.equal(res.status, 404, status)
    assert.match(body, /not connected/i)
    assert.equal(served(calls, "pk_b"), false, status)
  }
})

test("a host Core does not know is not served", async () => {
  core({})
  const { res } = await visit("www.unknown.com")
  assert.equal(res.status, 404)
})

test("cross-business: an answer for another host never opens a business on this host", async () => {
  const calls = core({ "www.evil.com": answer("www.victim.com", "pk_victim", "custom", "active") })
  const { res } = await visit("www.evil.com")
  assert.equal(res.status, 404)
  assert.equal(served(calls, "pk_victim"), false)
})

test("keyForHost: the pure decision", () => {
  const ok = answer("www.x.com", "pk_x", "custom", "active")
  assert.equal(keyForHost("www.x.com", ok), "pk_x")
  assert.equal(keyForHost("WWW.X.COM", ok), "pk_x", "host is case-insensitive")
  assert.equal(keyForHost("www.y.com", ok), null, "different host")
  assert.equal(keyForHost("www.x.com", { ...ok, domain_status: "verified" }), null)
  assert.equal(keyForHost("www.x.com", { ...ok, domain_status: null }), null)
  assert.equal(keyForHost("www.x.com", { ...ok, publishable_key: "" }), null)
  assert.equal(keyForHost("www.x.com", null), null)
  assert.equal(keyForHost("www.x.com", { ...ok, domain_kind: null }), null, "address answers are not host answers")
  // Legacy Sedra subdomain rows keep working; an older Core without the field is accepted (Core already filters).
  assert.equal(keyForHost("a.sedra.one", answer("a.sedra.one", "pk_s", "sedra_subdomain", "active")), "pk_s")
  const { domain_kind, domain_status, ...old } = ok
  assert.equal(keyForHost("www.x.com", old), "pk_x")
})
