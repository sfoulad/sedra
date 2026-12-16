// D14: web fonts without a render-blocking stylesheet. Offline: node --test test/unit/font-css.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { load } from "../helpers/harness.mjs"

const CSS = readFileSync(new URL("../fixtures/google-fonts-figtree-tajawal.css", import.meta.url), "utf8")
const ALLOWED = new Set(["Figtree", "Tajawal"])
const m = await load("font-css.ts")
const reply = (css, ok = true) => async () => new Response(css, { status: ok ? 200 : 503, headers: { "content-type": "text/css" } })

test("parse: keeps only validated faces and merges a variable font's weights into one file entry", () => {
  const faces = m.parseFontFaces(CSS, ALLOWED)
  const figtree = faces.filter((f) => f.family === "Figtree")
  assert.equal(figtree.length, 2, "latin and latin-ext, each once for weights 400, 600 and 700 (one file)")
  assert.deepEqual(figtree[0].weights, [400, 600, 700], "the three requested weights share one file")
  const tajawal = faces.filter((f) => f.family === "Tajawal")
  assert.equal(tajawal.length, 6, "static weights have one file each: 2 subsets x 3 weights")
  assert.ok(faces.every((f) => /^https:\/\/fonts\.gstatic\.com\/.+\.woff2$/.test(f.url)))
})

test("render: compact swap rules, a range for variable files, no copied text", () => {
  const css = m.renderFontFaces(m.parseFontFaces(CSS, ALLOWED))
  assert.match(css, /@font-face\{font-family:'Figtree';font-style:normal;font-weight:400 700;font-display:swap;src:url\(https:\/\/fonts\.gstatic\.com\/s\/figtree\/[^)]+\.woff2\) format\('woff2'\);unicode-range:U\+0000-00FF/)
  assert.match(css, /font-family:'Tajawal';font-style:normal;font-weight:700;/)
  assert.ok(css.length < CSS.length, "smaller than the original")
  assert.ok(!css.includes("/*"))
})

test("security: a hostile reply cannot inject CSS, other hosts, other families or bad ranges", () => {
  const evil = `/* latin */\n@font-face { font-family: 'Figtree'; font-style: normal; font-weight: 400; src: url(https://evil.example/x.woff2) format('woff2'); unicode-range: U+0000-00FF; }
/* latin */\n@font-face { font-family: 'Figtree'; font-style: normal; font-weight: 400; src: url(https://fonts.gstatic.com/s/a/b.woff2) format('woff2'); unicode-range: U+0000-00FF; } body{display:none}
/* latin */\n@font-face { font-family: 'Evil Font'; font-style: normal; font-weight: 400; src: url(https://fonts.gstatic.com/s/a/b.woff2) format('woff2'); unicode-range: U+0000-00FF; }
/* latin */\n@font-face { font-family: 'Figtree'; font-style: normal; font-weight: 400; src: url(https://fonts.gstatic.com/s/a/b.woff2) format('woff2'); unicode-range: U+0000;}body{x:y} }
/* latin */\n@font-face { font-family: 'Figtree'; font-style: normal; font-weight: 400; src: url(https://fonts.gstatic.com/s/a/c.woff2) format('woff2'); unicode-range: U+0000-00FF</style><script>alert(1)</script>; }`
  const out = m.renderFontFaces(m.parseFontFaces(evil, ALLOWED))
  assert.ok(!/evil|script|display:none|<|body/i.test(out), out)
})

test("preload: the shopper's language, regular weight, one file", () => {
  const faces = m.parseFontFaces(CSS, ALLOWED)
  const en = m.preloadFonts(faces, { locale: "en", latin: "Figtree", arabic: "Tajawal" })
  const ar = m.preloadFonts(faces, { locale: "ar", latin: "Figtree", arabic: "Tajawal" })
  assert.equal(en.length, 1)
  assert.match(en[0], /\/figtree\//)
  assert.equal(ar.length, 1)
  assert.match(ar[0], /\/tajawal\//)
  assert.deepEqual(m.preloadFonts(faces, { locale: "en", latin: "Lora", arabic: "Tajawal" }), [])
})

test("load: cached for 6 hours, an expired copy is served at once while it refreshes, and a failure falls back", async () => {
  m.resetFontCache()
  let n = 0
  const fetchOk = async (...a) => { n++; return reply(CSS)(...a) }
  const url = "https://fonts.googleapis.com/css2?family=Figtree:wght@400;600;700&display=swap"
  const t0 = 1_000_000
  const a = await m.loadFontFaces(url, ALLOWED, { fetch: fetchOk, now: t0 })
  assert.ok(a.length > 0)
  await m.loadFontFaces(url, ALLOWED, { fetch: fetchOk, now: t0 + 3600_000 })
  assert.equal(n, 1, "fresh: no second request")
  const stale = await m.loadFontFaces(url, ALLOWED, { fetch: fetchOk, now: t0 + 7 * 3600_000 })
  assert.deepEqual(stale, a, "expired but kept: served at once")
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(n, 2, "and refreshed in the background")
  m.resetFontCache()
  assert.equal(await m.loadFontFaces(url, ALLOWED, { fetch: reply("down", false), now: t0 }), null, "service down: null (the page links the stylesheet)")
  assert.equal(await m.loadFontFaces(url, ALLOWED, { fetch: reply("not css at all"), now: t0 }), null, "unexpected reply: null")
  assert.equal(await m.loadFontFaces(url, ALLOWED, { fetch: async () => { throw new TypeError("network") }, now: t0 }), null)
})

test("load: a slow first request gives up after the timeout, and the page is not held", async () => {
  m.resetFontCache()
  const url = "https://fonts.googleapis.com/css2?family=Tajawal:wght@400&display=swap"
  const slow = () => new Promise((res) => setTimeout(() => res(reply(CSS)()), 300))
  const t = Date.now()
  assert.equal(await m.loadFontFaces(url, ALLOWED, { fetch: slow, timeoutMs: 30 }), null)
  assert.ok(Date.now() - t < 200)
  await new Promise((r) => setTimeout(r, 400))
  assert.ok((await m.loadFontFaces(url, ALLOWED, { fetch: slow, timeoutMs: 30 })).length > 0, "the abandoned request still filled the cache")
})

test("load: the edge cache is read through the same validator", async () => {
  m.resetFontCache()
  const store = new Map()
  const cache = { put: async (k, v) => { store.set(k.url, await v.text()) }, match: async (k) => (store.has(k.url) ? new Response(store.get(k.url)) : undefined) }
  const url = "https://fonts.googleapis.com/css2?family=Figtree:wght@400&display=swap"
  const a = await m.loadFontFaces(url, ALLOWED, { fetch: reply(CSS), cache, now: 5 })
  assert.ok(a.length)
  m.resetFontCache()
  const b = await m.loadFontFaces(url, ALLOWED, { fetch: async () => { throw new Error("must not fetch") }, cache, now: 6 })
  assert.deepEqual(b, a)
  m.resetFontCache()
  for (const k of store.keys()) store.set(k, JSON.stringify([{ family: "Figtree", style: "normal", subset: "latin", weights: [400], url: "https://evil.example/a.woff2", range: "U+0000" }]))
  assert.equal(await m.loadFontFaces(url, ALLOWED, { fetch: reply("down", false), cache, now: 7 }), null, "a tampered cache entry is never inlined")
})
