/**
 * Storefront CPU benchmark. Bundles the Worker exactly as the test harness does, then calls its fetch handler in-process
 * (V8, the engine workerd uses) against canned Store API replies, so the figures are the Worker's own work: routing,
 * JSON parsing, rendering, escaping and encoding. Builds are interleaved per round so machine state hits each alike.
 *
 *   node bench/profile.mjs                          # this checkout's src/
 *   BENCH_BASE=origin/foulad/main node bench/profile.mjs   # plus the same routes on another commit, for comparison
 *
 * Local numbers, not production: no network, no Cloudflare runtime limits, and per-request log lines are muted
 * (console.log is replaced while timing). CPU is this process's user+system time per request.
 */
import { execSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import { fixtures, product } from "../test/helpers/harness.mjs"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 5), N = Number(process.env.BENCH_N ?? 2000), WARM = 300

async function bundleFrom(srcDir) {
  const out = join(mkdtempSync(join(tmpdir(), "sf-bench-")), "worker.mjs")
  await build({
    entryPoints: [join(srcDir, "index.tsx")], bundle: true, format: "esm", platform: "neutral", target: "es2022", outfile: out,
    logLevel: "silent", external: ["node:*"], jsx: "automatic", jsxImportSource: "hono/jsx", mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "import"], nodePaths: [join(ROOT, "node_modules")],
  })
  return (await import(pathToFileURL(out).href)).default
}

const builds = []
if (process.env.BENCH_BASE) {
  const dir = join(ROOT, "bench", ".base")
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
  execSync(`git archive ${process.env.BENCH_BASE} src | tar -x -C ${dir}`, { cwd: ROOT })
  builds.push([process.env.BENCH_BASE, await bundleFrom(join(dir, "src"))])
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }))
}
builds.push(["this checkout", await bundleFrom(join(ROOT, "src"))])

// A 48-product catalogue with images, categories and Arabic titles, so listing pages render real work.
const backend = fixtures()
const cats = [{ id: "pcat_1", handle: "tools", name: "Tools", metadata: {} }, { id: "pcat_2", handle: "paint", name: "Paint", metadata: {} }]
backend.categories = cats
backend.products = Array.from({ length: 48 }, (_, i) => product(`item-${i}`, 1 + i * 0.25, i % 7, {
  description: `A sturdy item number ${i}, `.repeat(8), thumbnail: `https://cdn.test/p/${i}.jpg`,
  images: [{ id: `img_${i}`, url: `https://cdn.test/p/${i}.jpg` }, { id: `img_${i}b`, url: `https://cdn.test/p/${i}b.jpg` }],
  categories: [cats[i % 2]], metadata: { title_ar: `منتج ${i}` },
}))
// Canned replies, serialised once: the benchmark should time the Worker, not the fixture server.
const body = (u) => {
  const p = u.pathname
  if (p === "/store/sedra/tenant") return { tenant: backend.tenant }
  if (p === "/store/sedra/site") return { site: null }
  if (p === "/store/sedra/categories") return { product_categories: backend.categories }
  if (p === "/store/sedra/search") return { product_ids: backend.products.map((x) => x.id), count: 48, limit: 100, offset: 0, has_more: false, truncated: false }
  if (p === "/store/products") {
    const h = u.searchParams.get("handle"), ids = u.searchParams.getAll("id[]")
    const list = backend.products.filter((x) => (!h || x.handle === h) && (!ids.length || ids.includes(x.id)))
    return { products: list, count: list.length }
  }
  if (p === "/store/sedra/payment-providers") return backend.payment
  if (p === "/store/sedra/delivery-options") return { options: backend.delivery }
  return {}
}
const canned = new Map()
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input.url)
  const key = u.pathname + u.search
  if (!canned.has(key)) canned.set(key, JSON.stringify(body(u)))
  return new Response(canned.get(key), { headers: { "content-type": "application/json" } })
}

const routes = [
  ["home EN", "/", ""], ["home AR", "/", "fos_lang=ar"], ["products listing", "/products", ""],
  ["product page", "/products/item-3", ""], ["search", "/search?q=item", ""], ["cart (empty)", "/cart", ""],
  ["sitemap.xml", "/sitemap.xml", ""], ["robots.txt", "/robots.txt", ""], ["health", "/health", ""],
]
let seq = 0
const env = () => ({ MEDUSA_URL: "http://backend.test", PUBLISHABLE_KEY: `pk_bench_${++seq}` })
const call = async (w, e, path, cookie) => {
  const r = await w.fetch(new Request("https://store.test" + path, { headers: cookie ? { cookie } : {}, redirect: "manual" }), e, { waitUntil() {}, passThroughOnException() {} })
  return [r.status, (await r.arrayBuffer()).byteLength]
}
const q = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))]
const res = builds.map(() => Object.fromEntries(routes.map(([n]) => [n, { cpu: [], p50: [], p99: [], status: 0, bytes: 0 }])))
const log = console.log
for (let round = 0; round < ROUNDS; round++) {
  for (const [bi, [, w]] of builds.entries()) {
    const e = env()
    console.log = () => {}
    for (const [name, path, cookie] of routes) {
      for (let i = 0; i < WARM; i++) await call(w, e, path, cookie)
      const lat = []
      const c0 = process.cpuUsage()
      let last
      for (let i = 0; i < N; i++) { const t = performance.now(); last = await call(w, e, path, cookie); lat.push(performance.now() - t) }
      const c = process.cpuUsage(c0)
      const r = res[bi][name]
      r.cpu.push((c.user + c.system) / N); r.p50.push(q(lat, 0.5)); r.p99.push(q(lat, 0.99)); [r.status, r.bytes] = last
    }
    console.log = log
  }
}
const med = (a) => q(a, 0.5)
const fmt = (a, d) => `${med(a).toFixed(d)} (${Math.min(...a).toFixed(d)}–${Math.max(...a).toFixed(d)})`
console.log(`| Route | ${builds.map(([l]) => `${l}: status, bytes | CPU µs | p50 ms | p99 ms`).join(" | ")} |`)
console.log(`|---|${builds.map(() => "---|---:|---:|---:|").join("")}`)
for (const [name] of routes) console.log(`| ${name} | ${res.map((b) => { const r = b[name]; return `${r.status}, ${r.bytes} | ${fmt(r.cpu, 0)} | ${fmt(r.p50, 3)} | ${fmt(r.p99, 3)}` }).join(" | ")} |`)
console.log(`\n${ROUNDS} rounds x ${N} requests per route after ${WARM} warm-up; median (lowest–highest round). Node ${process.version}.`)
