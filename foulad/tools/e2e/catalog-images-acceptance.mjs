#!/usr/bin/env node
/**
 * D14 criterion 1: every catalog photo of qa-shop has all its responsive sizes (0 missing).
 *
 * READ-ONLY. Only public GETs (the storefront Store API with qa-shop's publishable key) and HEADs of public media URLs:
 * nothing is created, changed or deleted, so it is safe against production. It reads the product images and thumbnails
 * qa-shop publishes, keeps those stored as imported catalog photos (media.sedra.one/media/<business>/products/<name>.png|jpg)
 * and HEADs <name>-w480.webp, -w960.webp and -w1600.webp. The product subscriber (subscribers/catalog-image-sizes.ts) and the
 * hourly repair sweep (jobs/catalog-image-repair.ts) make those sizes; this suite proves they did.
 *
 *   BASE_URL=https://api.sedra.one QA_PK_QA_SHOP=pk_... node catalog-images-acceptance.mjs
 *   (or SECRETS=... for a local seed; same fixture loader as the other suites, lib/env-fixtures.mjs)
 *
 * Options (environment variables):
 *   WAIT_MINUTES=<n>   poll every 60 s for up to n minutes until nothing is missing (the sweep runs at :23 every hour)
 *   PROBE_URL=<url>    a specific photo that must be on a qa-shop product and have all sizes (proves the event path:
 *                      create or update a qa-shop product with that image, then run this)
 *   ALLOW_EMPTY=1      pass (exit 0) when qa-shop has no catalog photo at all; otherwise that is inconclusive (exit 3)
 * Exit codes: 0 all sizes present, 1 sizes missing (or the probe is absent), 2 setup error, 3 inconclusive (no photos).
 */
import { loadFixtures } from "./lib/env-fixtures.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const MEDIA = (process.env.MEDIA_PUBLIC_URL || "https://media.sedra.one").replace(/\/$/, "")
const HANDLE = "qa-shop"
const WIDTHS = [480, 960, 1600]
const PRODUCT_IMAGE = /^media\/([a-z0-9][a-z0-9-]{1,62})\/products\/([A-Za-z0-9_-]{1,120})\.(png|jpe?g)$/i
const WAIT_MS = Math.max(0, Number(process.env.WAIT_MINUTES || 0)) * 60_000

const S = await loadFixtures().catch((e) => { console.error(`setup: ${e.message}`); process.exit(2) })
const pk = S.tenants?.[HANDLE]?.publishable_key
if (!pk) { console.error(`setup: no publishable key for ${HANDLE} (QA_PK_QA_SHOP or the SECRETS file)`); process.exit(2) }

async function imageUrls() {
  const urls = new Set()
  for (let offset = 0, page = 0; page < 50; page++) {
    const r = await fetch(`${BASE}/store/products?limit=100&offset=${offset}&fields=id,thumbnail,*images`, { headers: { "x-publishable-api-key": pk } })
    if (!r.ok) throw new Error(`/store/products answered ${r.status}`)
    const j = await r.json()
    for (const p of j.products ?? []) {
      if (p.thumbnail) urls.add(p.thumbnail)
      for (const i of p.images ?? []) if (i?.url) urls.add(i.url)
    }
    offset += 100
    if (offset >= (j.count ?? 0)) break
  }
  return [...urls]
}

const head = async (url) => (await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(15_000) }).catch(() => null))?.status === 200

async function check() {
  const all = await imageUrls()
  const catalog = []
  for (const u of all) {
    if (!u.startsWith(MEDIA + "/")) continue
    const key = u.slice(MEDIA.length + 1)
    const m = PRODUCT_IMAGE.exec(key)
    if (m && m[1] === HANDLE) catalog.push({ url: u, stem: key.slice(0, -(m[3].length + 1)) })
  }
  const missing = []
  for (const c of catalog) for (const w of WIDTHS) if (!(await head(`${MEDIA}/${c.stem}-w${w}.webp`))) missing.push(`${c.stem}-w${w}.webp`)
  return { published: all.length, catalog: catalog.length, urls: new Set(all), missing }
}

let r
for (const deadline = Date.now() + WAIT_MS; ; ) {
  r = await check()
  const probeAbsent = process.env.PROBE_URL && !r.urls.has(process.env.PROBE_URL)
  if ((!r.missing.length && !probeAbsent) || Date.now() >= deadline) break
  console.log(`waiting: ${r.missing.length} size(s) missing${probeAbsent ? ", probe not on a product yet" : ""}; next check in 60 s`)
  await new Promise((res) => setTimeout(res, 60_000))
}
console.log(`${HANDLE}: ${r.published} published image url(s), ${r.catalog} imported catalog photo(s), ${r.missing.length} size(s) missing`)
for (const m of r.missing.slice(0, 20)) console.log(`  missing ${m}`)
if (process.env.PROBE_URL && !r.urls.has(process.env.PROBE_URL)) { console.error("FAIL: PROBE_URL is not on any published qa-shop product"); process.exit(1) }
if (r.missing.length) { console.error("FAIL: sizes are missing (run the repair job, or the operator script with SEDRA_CATALOG_IMAGES_APPLY=1)"); process.exit(1) }
if (!r.catalog) {
  if (process.env.ALLOW_EMPTY === "1") { console.log("PASS (empty): qa-shop has no catalog photo"); process.exit(0) }
  console.error("INCONCLUSIVE: qa-shop has no imported catalog photo to verify (set PROBE_URL after adding one, or ALLOW_EMPTY=1)")
  process.exit(3)
}
console.log("PASS: every catalog photo of qa-shop has all its sizes")
