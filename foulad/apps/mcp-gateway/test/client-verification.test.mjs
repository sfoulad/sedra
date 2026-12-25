/**
 * Verified client recognition (OpenAI ChatGPT): a client is verified only when a machine-checkable property holds, never
 * by name, logo or hostname. Covers the pin, the redirect, the confirm fetch (no redirects, size and time limits, negative
 * cache, SSRF-shaped client_ids never fetched), the consent line in English and Arabic (RTL), and that verification
 * changes no scope or permission. Offline: the metadata fetch is injected.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "client-verification-"))
for (const m of ["client-attestation", "client-identity-view", "security", "pages"]) await build({ entryPoints: [path.join(here, `../src/${m}.ts`)], bundle: true, format: "esm", platform: "neutral", outfile: path.join(dir, `${m}.mjs`), logLevel: "silent" })
const load = (m) => import(pathToFileURL(path.join(dir, `${m}.mjs`)).href)
const { confirmPinnedDocument, confirmIdentity, CONFIRM_MAX_BYTES, CONFIRM_NEGATIVE_TTL_MS, CONFIRM_TTL_MS } = await load("client-attestation")
const { clientIdentity, isPinnedClientId, scopesForAccess, cimdHost } = await load("security")
const { clientHeader } = await load("pages")
const { VERIFIED_NOTE } = await load("client-identity-view")

const G = "https://chatgpt.com/oauth/client.json"
const R = "https://chatgpt.com/connector_platform_oauth_redirect"
// The document as published by OpenAI (fetched 2026-12-25).
const DOC = { client_id: G, client_uri: "https://chatgpt.com/", redirect_uris: [R], client_name: "ChatGPT", token_endpoint_auth_method: "private_key_jwt", token_endpoint_auth_methods_supported: ["none", "private_key_jwt"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], jwks_uri: "https://chatgpt.com/oauth/jwks.json" }
const json = (body, init = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200, headers: { "content-type": "application/json; charset=utf-8" }, ...init })
const fetcher = (impl) => { const f = async (url, init) => { f.calls.push({ url, init }); return impl(url, init) }; f.calls = []; return f }
const run = (impl, o = {}) => { const fetch = fetcher(impl); const cache = new Map(); return { fetch, cache, confirm: (client = G, redirect = R, now = () => 1_000) => confirmPinnedDocument(client, redirect, { fetch, cache, now, ...o }) } }

test("the pin: exact ChatGPT client_id and its one stable callback verify; nothing else does", () => {
  const id = (o) => clientIdentity({ clientId: G, clientName: "ChatGPT", isCimd: true, redirectUri: R, ...o })
  assert.deepEqual([id().verified_domain, id().verified_platform], ["chatgpt.com", "ChatGPT"])
  assert.equal(isPinnedClientId(G), true)
  const no = (o, why) => assert.deepEqual([id(o).verified_domain, id(o).verified_platform], [null, null], why)
  no({ redirectUri: "https://chatgpt.com/connector/oauth/abc123" }, "per-app callback is not pinned")
  no({ redirectUri: `${R}?x=1` }, "query on the redirect")
  no({ redirectUri: `${R}/` }, "trailing slash on the redirect")
  no({ redirectUri: "https://chatgpt.com.evil.example/connector_platform_oauth_redirect" }, "lookalike redirect host")
  no({ redirectUri: "https://evil.example/connector_platform_oauth_redirect" }, "other redirect host")
  no({ redirectUri: "http://chatgpt.com/connector_platform_oauth_redirect" }, "http redirect")
  no({ redirectUri: undefined }, "no redirect")
  no({ clientId: `${G}/` }, "trailing slash on client_id")
  no({ clientId: `${G}?x=1` }, "query on client_id")
  no({ clientId: "https://chatgpt.com/oauth/abc123/client.json", redirectUri: "https://chatgpt.com/connector/oauth/abc123" }, "per-app client_id is not pinned")
  no({ clientId: "https://chatgpt.com.evil.example/oauth/client.json" }, "spoofed domain")
  no({ clientId: "https://evil.example/oauth/client.json" }, "other host, same path")
  no({ clientId: "https://foo.chatgpt.com/oauth/client.json" }, "subdomain")
  no({ isCimd: false }, "the OAuth library did not resolve it as CIMD")
  no({ clientId: "Xk2c9AbQ1pLm0zR7", isCimd: false, clientName: "ChatGPT" }, "DCR client named ChatGPT returning to chatgpt.com")
  assert.equal(id({ clientName: "Totally Not ChatGPT" }).verified_platform, "ChatGPT", "the platform label comes from the pin, not the document name")
})

test("confirm: a matching document verifies; the fetch is GET, https, no redirects", async () => {
  const t = run(() => json(DOC))
  assert.equal(await t.confirm(), true)
  assert.equal(t.fetch.calls.length, 1)
  assert.equal(t.fetch.calls[0].url, G)
  assert.equal(t.fetch.calls[0].init.redirect, "manual")
  assert.equal(t.fetch.calls[0].init.method, "GET")
  assert.ok(t.fetch.calls[0].init.signal)
  const id = clientIdentity({ clientId: G, clientName: "ChatGPT", isCimd: true, redirectUri: R })
  assert.equal((await confirmIdentity(id, R, { fetch: t.fetch, cache: new Map(), now: () => 5 })).verified_platform, "ChatGPT")
})

test("confirm fails closed: metadata fetch failure, status, redirect, content type, malformed, wrong client_id", async () => {
  const cases = {
    "network error": () => { throw new TypeError("fetch failed") },
    "HTTP 500": () => json(DOC, { status: 500 }),
    "HTTP 404": () => json(DOC, { status: 404 }),
    "redirect 301 to a private address": () => new Response(null, { status: 301, headers: { location: "http://169.254.169.254/latest/meta-data" } }),
    "redirect 302 to the same document": () => new Response(null, { status: 302, headers: { location: G } }),
    "html content type": () => new Response(JSON.stringify(DOC), { status: 200, headers: { "content-type": "text/html" } }),
    "no content type": () => new Response(JSON.stringify(DOC), { status: 200 }),
    "not json": () => json("<html>"),
    "json array": () => json([DOC]),
    "client_id differs": () => json({ ...DOC, client_id: "https://chatgpt.com/oauth/other.json" }),
    "carries a client_secret": () => json({ ...DOC, client_secret: "x" }),
    "no redirect_uris": () => json({ ...DOC, redirect_uris: undefined }),
  }
  for (const [name, impl] of Object.entries(cases)) assert.equal(await run(impl).confirm(), false, name)
})

test("confirm: extra, missing or mismatched redirect URIs in the document are refused", async () => {
  assert.equal(await run(() => json({ ...DOC, redirect_uris: [R, "https://evil.example/cb"] })).confirm(), false, "extra redirect URI")
  assert.equal(await run(() => json({ ...DOC, redirect_uris: [R, "https://chatgpt.com/connector/oauth/abc123"] })).confirm(), false, "extra per-app redirect URI outside the pin")
  assert.equal(await run(() => json({ ...DOC, redirect_uris: ["https://chatgpt.com/connector/oauth/abc123"] })).confirm(), false, "document lists only another redirect")
  assert.equal(await run(() => json({ ...DOC, redirect_uris: [] })).confirm(), false, "empty list")
  // The used redirect must be in the document AND in the pin.
  assert.equal(await run(() => json({ ...DOC, redirect_uris: [R] })).confirm(G, "https://chatgpt.com/connector/oauth/abc123"), false)
  assert.equal(await run(() => json(DOC)).confirm(G, `${R}#frag`), false)
})

test("confirm: oversized metadata is refused (declared and streamed), and a slow origin times out", async () => {
  const big = JSON.stringify({ ...DOC, pad: "x".repeat(CONFIRM_MAX_BYTES) })
  assert.equal(await run(() => json(big)).confirm(), false, "streamed over the cap")
  assert.equal(await run(() => json(big, { headers: { "content-type": "application/json", "content-length": String(big.length) } })).confirm(), false, "declared over the cap")
  let cancelled = false
  const endless = () => new Response(new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode("x".repeat(1024))) }, cancel() { cancelled = true } }), { status: 200, headers: { "content-type": "application/json" } })
  assert.equal(await run(endless).confirm(), false, "endless body")
  assert.equal(cancelled, true, "the body is cancelled once the cap is crossed")
  const hang = (_u, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))))
  const t0 = Date.now()
  assert.equal(await run(hang).confirm(), false)
  assert.ok(Date.now() - t0 < 8_000, "gave up after the timeout")
})

test("confirm: positive and negative results are cached briefly, per client and redirect", async () => {
  let t = 1_000
  const ok = run(() => json(DOC))
  assert.equal(await ok.confirm(G, R, () => t), true)
  t += CONFIRM_TTL_MS - 1
  assert.equal(await ok.confirm(G, R, () => t), true)
  assert.equal(ok.fetch.calls.length, 1, "served from the cache inside the TTL")
  t += 2
  await ok.confirm(G, R, () => t)
  assert.equal(ok.fetch.calls.length, 2, "re-fetched after the TTL")

  let t2 = 1_000
  const bad = run(() => json(DOC, { status: 503 }))
  assert.equal(await bad.confirm(G, R, () => t2), false)
  assert.equal(await bad.confirm(G, R, () => t2 + CONFIRM_NEGATIVE_TTL_MS - 1), false)
  assert.equal(bad.fetch.calls.length, 1, "a failure is cached too")
  t2 += CONFIRM_NEGATIVE_TTL_MS + 1
  await bad.confirm(G, R, () => t2)
  assert.equal(bad.fetch.calls.length, 2)
  assert.ok(CONFIRM_TTL_MS <= 10 * 60_000 && CONFIRM_NEGATIVE_TTL_MS <= 60_000, "short TTLs")
})

test("SSRF-shaped, lookalike and unpinned client_ids are never fetched", async () => {
  const targets = [
    "http://chatgpt.com/oauth/client.json", "https://127.0.0.1/oauth/client.json", "https://169.254.169.254/latest/meta-data", "https://[::1]/client.json",
    "https://localhost/client.json", "https://10.0.0.5/client.json", "https://192.168.1.1/x", "https://metadata.google.internal/x", "https://chatgpt.com@evil.example/oauth/client.json",
    "https://chatgpt.com.evil.example/oauth/client.json", "https://chatgpt.com/oauth/client.json/", "https://chatgpt.com/oauth/client.json?x=1", "https://chatgpt.com/oauth/client.json#x",
    "https://chatgpt.com/oauth/abc123/client.json", "https://claude.ai/oauth/mcp-oauth-client-metadata", "https://agent.acme.example/client.json", "javascript:alert(1)", "", "constructor", "__proto__",
  ]
  for (const target of targets) {
    const t = run(() => json(DOC))
    assert.equal(await t.confirm(target, R), false, target)
    assert.equal(t.fetch.calls.length, 0, `no fetch for ${target}`)
    // And through the identity path, with a client the library supposedly resolved as CIMD.
    const t2 = run(() => json(DOC))
    const id = clientIdentity({ clientId: target, clientName: "ChatGPT", isCimd: true, redirectUri: R })
    const out = await confirmIdentity(id, R, { fetch: t2.fetch, cache: new Map() })
    assert.equal(out.verified_domain, null, target)
    assert.equal(t2.fetch.calls.length, 0, `no fetch (identity) for ${target}`)
  }
  assert.equal(cimdHost("https://169.254.169.254/x"), null)
})

test("a pinned client whose document fails confirmation loses the verified claim, keeps the unverified warning", async () => {
  const id = clientIdentity({ clientId: G, clientName: "ChatGPT", isCimd: true, redirectUri: R })
  const out = await confirmIdentity(id, R, { fetch: fetcher(() => json(DOC, { status: 500 })), cache: new Map() })
  assert.deepEqual([out.verified_domain, out.verified_platform, out.metadata_host], [null, null, "chatgpt.com"])
  const html = clientHeader({ oauthReq: { redirectUri: R }, client: out }, "en")
  assert.match(html, /class="id unverified"/)
  assert.match(html, /Unverified app published at/)
  assert.doesNotMatch(html, /class="badge"/)
  // Claude's existing entries are not re-fetched (they rely on the library fetch plus the redirect pin).
  const cl = clientIdentity({ clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata", clientName: "Claude", isCimd: true, redirectUri: "https://claude.ai/api/mcp/auth_callback" })
  const f = fetcher(() => { throw new Error("must not be called") })
  assert.equal((await confirmIdentity(cl, "https://claude.ai/api/mcp/auth_callback", { fetch: f, cache: new Map() })).verified_platform, "Claude")
  assert.equal(f.calls.length, 0)
})

test("consent line: verified ChatGPT in English and Arabic (RTL), neutral, no extra permission", () => {
  const verified = clientIdentity({ clientId: G, clientName: "ChatGPT", isCimd: true, redirectUri: R })
  const en = clientHeader({ oauthReq: { redirectUri: R }, client: verified }, "en")
  assert.match(en, /class="badge">Verified</)
  assert.match(en, /<strong>ChatGPT<\/strong>/)
  assert.ok(en.includes(VERIFIED_NOTE.en))
  assert.match(en, /does not change what the app can access/)
  const ar = clientHeader({ oauthReq: { redirectUri: R }, client: verified }, "ar")
  assert.match(ar, /class="badge">موثّق</)
  assert.ok(ar.includes(VERIFIED_NOTE.ar))
  assert.match(ar, /<span class="host" dir="ltr">chatgpt\.com<\/span>/, "host stays left-to-right inside RTL text")
  assert.match(ar, /<strong>ChatGPT<\/strong>/, "platform name markup unchanged from the existing verified line")
  assert.match(ar, /<code dir="ltr">chatgpt\.com<\/code>/)
  assert.match(VERIFIED_NOTE.ar, /[\u0600-\u06FF]/)
  for (const html of [en, ar]) { assert.doesNotMatch(html, /<(img|a|script)\b/i, "no logo, link or script"); assert.doesNotMatch(html, /openai/i, "no extra branding") }
  // A self-declared name never reads as verified, in either language.
  const spoof = clientIdentity({ clientId: "Xk2c9AbQ1pLm0zR7", clientName: "ChatGPT (verified) OpenAI", isCimd: false, redirectUri: R })
  for (const loc of ["en", "ar"]) {
    const h = clientHeader({ oauthReq: { redirectUri: R }, client: spoof }, loc)
    assert.match(h, /class="id unverified"/); assert.doesNotMatch(h, /class="badge"/); assert.ok(!h.includes(VERIFIED_NOTE[loc]))
  }
  // A bidi-override name is cleaned.
  assert.equal(clientIdentity({ clientId: G, clientName: "Chat‮GPT", isCimd: true, redirectUri: R }).name, "ChatGPT")
})

test("Claude's verified line keeps the markup the release acceptance suites assert", () => {
  const R2 = "https://claude.ai/api/mcp/auth_callback"
  const cl = clientIdentity({ clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata", clientName: "Claude", isCimd: true, redirectUri: R2 })
  assert.match(clientHeader({ oauthReq: { redirectUri: R2 }, client: cl }, "en"), /class="badge">Verified<\/span> <strong>Claude<\/strong> <span class="host" dir="ltr">claude\.ai<\/span>/)
  const cc = clientIdentity({ clientId: "https://claude.ai/oauth/claude-code-client-metadata", clientName: "Claude Code", isCimd: true, redirectUri: "http://localhost:53682/callback" })
  assert.match(clientHeader({ oauthReq: { redirectUri: "http://localhost:53682/callback" }, client: cc }, "en"), /class="badge">Verified<\/span> <strong>Claude Code<\/strong>/)
})

test("verification changes no scope, role or approval: the client identity reaches no grant logic", () => {
  const src = fs.readFileSync(path.join(here, "../src/authorize.ts"), "utf8")
  // The only reads of the verified fields in the authorization flow: the attestation to Core (cimdOf).
  assert.equal([...src.matchAll(/verified_(domain|platform)/g)].length, 1)
  assert.match(src, /const cimdOf = .*verified_domain/)
  assert.doesNotMatch(src.replace(/const cimdOf[^\n]*\n/, ""), /verified_/)
  // The identity view and the confirm module touch no permission, scope, role or approval code.
  for (const f of ["client-identity-view.ts", "client-attestation.ts"]) assert.doesNotMatch(fs.readFileSync(path.join(here, "../src", f), "utf8").replace(/\/\*[\s\S]*?\*\//g, ""), /scopesForAccess|permissionGroups|accessOptions|approval|role/i, f)
})
