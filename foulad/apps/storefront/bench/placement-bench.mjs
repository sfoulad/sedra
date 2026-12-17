#!/usr/bin/env node
/**
 * Smart Placement benchmark (owner decision 2026-11-30: benchmark before enabling).
 *
 * Measures anonymous page latency from THIS machine against two or more benchmark Workers that run the same
 * storefront code with different `placement` settings (bench/wrangler.bench.jsonc). Run it from each vantage point
 * (Bahrain first, then the other GCC countries and the comparison regions) and keep the JSON files.
 *
 *   node bench/placement-bench.mjs --label BH-aws-me-south-1 \
 *     --target on=https://sedra-bench-placement-on.<account>.workers.dev \
 *     --target off=https://sedra-bench-placement-off.<account>.workers.dev \
 *     [--paths /,/products,/products/<handle>,/search] [--rounds 30] [--delay-ms 1100] [--out results.json] [--debug-token <token>]
 *   node bench/placement-bench.mjs --compare results/*.json      # one table across every vantage point
 *
 * Safety: production storefront hosts are refused (benchmark Workers only); GET only, no cookies, no credentials;
 * requests are spaced (default 1.1 s) so one vantage point stays under Core's 60-a-minute tenant limit per IP.
 * Requires Node 20 or later. No dependencies.
 */
import { writeFileSync, readFileSync } from "node:fs"

/** Hosts this script must never measure: production storefronts and websites. */
export const PRODUCTION_HOSTS = [/(^|\.)sedra\.one$/i, /(^|\.)foulad-os-store-[a-z]+\./i, /^sedra-sites\./i]

export function assertBenchTarget(url) {
  const u = new URL(url)
  if (u.protocol !== "https:") throw new Error(`${url}: https only`)
  if (PRODUCTION_HOSTS.some((re) => re.test(u.hostname))) throw new Error(`${url}: production storefront hosts are not benchmarked; use the sedra-bench-placement-* Workers`)
  return u
}

/** Parses `Server-Timing` into { total, core, html, cache } (ms where numeric). */
export function parseServerTiming(h) {
  const out = {}
  for (const part of (h ?? "").split(",")) {
    const [name, ...params] = part.trim().split(";")
    const dur = params.find((p) => p.trim().startsWith("dur="))
    const desc = params.find((p) => p.trim().startsWith("desc="))
    if (name === "total" && dur) out.total = Number(dur.split("=")[1])
    if (name === "core" && dur) out.core = Number(dur.split("=")[1])
    if (name === "html" && desc) out.html = desc.split("=")[1].replace(/"/g, "")
    if (name === "cache" && desc) out.cache = desc.split("=")[1].replace(/"/g, "")
  }
  return out
}

/** The data centre that answered, from `cf-ray` ("8f1c...-BAH" -> "BAH"). */
export const colo = (ray) => (ray && /-([A-Z]{3})$/.exec(ray)?.[1]) || null

export function quantile(xs, q) {
  const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  const i = (v.length - 1) * q
  const lo = Math.floor(i), hi = Math.ceil(i)
  return Math.round((v[lo] + (v[hi] - v[lo]) * (i - lo)) * 10) / 10
}

/** Summary per target and path. */
export function summarise(samples) {
  const groups = new Map()
  for (const s of samples) {
    const k = `${s.target}\t${s.path}`
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(s)
  }
  return [...groups.entries()].map(([k, xs]) => {
    const [target, path] = k.split("\t")
    const ok = xs.filter((x) => x.status === 200)
    const count = (f) => Object.entries(xs.reduce((m, x) => ((m[f(x) ?? "-"] = (m[f(x) ?? "-"] ?? 0) + 1), m), {})).map(([a, b]) => `${a}:${b}`).join(" ")
    return {
      target, path, n: xs.length, errors: xs.length - ok.length,
      ttfb_p50: quantile(ok.map((x) => x.ttfb), 0.5), ttfb_p95: quantile(ok.map((x) => x.ttfb), 0.95),
      total_p50: quantile(ok.map((x) => x.total), 0.5), total_p95: quantile(ok.map((x) => x.total), 0.95),
      worker_p50: quantile(ok.map((x) => x.st.total), 0.5), core_p50: quantile(ok.map((x) => x.st.core), 0.5),
      colos: count((x) => x.colo), placement: count((x) => x.placement),
    }
  })
}

function args(argv) {
  const o = { target: [], paths: "/,/products,/search", rounds: 30, warmup: 3, delayMs: 1100, label: "unlabelled", out: null, compare: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i]
    if (a === "--target") o.target.push(v())
    else if (a === "--paths") o.paths = v()
    else if (a === "--rounds") o.rounds = Number(v())
    else if (a === "--warmup") o.warmup = Number(v())
    else if (a === "--delay-ms") o.delayMs = Number(v())
    else if (a === "--label") o.label = v()
    else if (a === "--debug-token") o.debugToken = v()
    else if (a === "--out") o.out = v()
    else if (a === "--compare") { while (argv[i + 1] && !argv[i + 1].startsWith("--")) o.compare.push(argv[++i]) }
    else throw new Error(`unknown argument ${a}`)
  }
  return o
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const shuffle = (xs) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] } return a }

// The Worker adds Server-Timing only to a debug request (header x-sedra-debug = its EDGE_HEALTH_TOKEN).
async function measure(target, base, path, debugToken) {
  const t0 = performance.now()
  try {
    const res = await fetch(new URL(path, base), { headers: { "user-agent": "sedra-placement-bench/1", accept: "text/html", ...(debugToken ? { "x-sedra-debug": debugToken } : {}) }, redirect: "manual", cache: "no-store" })
    const ttfb = performance.now() - t0
    await res.arrayBuffer()
    const total = performance.now() - t0
    return { target, path, status: res.status, ttfb: Math.round(ttfb * 10) / 10, total: Math.round(total * 10) / 10, colo: colo(res.headers.get("cf-ray")), placement: res.headers.get("cf-placement"), st: parseServerTiming(res.headers.get("server-timing")), at: new Date().toISOString() }
  } catch (e) {
    return { target, path, status: 0, error: String(e?.message ?? e), ttfb: null, total: null, colo: null, placement: null, st: {}, at: new Date().toISOString() }
  }
}

function table(rows, cols) {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)))
  const line = (r) => cols.map((c, i) => String(r[c] ?? "").padEnd(w[i])).join("  ")
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), ...rows.map(line)].join("\n")
}

async function main() {
  const o = args(process.argv.slice(2))
  const cols = ["target", "path", "n", "errors", "ttfb_p50", "ttfb_p95", "total_p50", "worker_p50", "core_p50", "colos", "placement"]
  if (o.compare.length) {
    const rows = []
    for (const f of o.compare) {
      const r = JSON.parse(readFileSync(f, "utf8"))
      for (const s of r.summary) rows.push({ vantage: r.label, ...s })
    }
    console.log(table(rows, ["vantage", ...cols]))
    return
  }
  if (o.target.length < 2) throw new Error("give at least two --target name=url (placement on and off)")
  const targets = o.target.map((t) => { const i = t.indexOf("="); const name = t.slice(0, i); return { name, base: assertBenchTarget(t.slice(i + 1)).href } })
  const paths = o.paths.split(",").map((p) => p.trim()).filter(Boolean)
  for (const p of paths) if (!p.startsWith("/") || /[?&](q|preview|cart_id)=/.test(p)) throw new Error(`${p}: anonymous public pages only`)
  console.error(`warm-up: ${o.warmup} round(s), then ${o.rounds} measured rounds; ${targets.length} targets x ${paths.length} paths; ${o.delayMs} ms apart`)
  const samples = []
  for (let round = -o.warmup; round < o.rounds; round++) {
    // Interleaved and shuffled each round, so drift in the network or in Core hits every arm alike.
    for (const { t, p } of shuffle(targets.flatMap((t) => paths.map((p) => ({ t, p }))))) {
      const s = await measure(t.name, t.base, p, o.debugToken)
      if (round >= 0) samples.push(s)
      await sleep(o.delayMs)
    }
    if (round >= 0 && (round + 1) % 10 === 0) console.error(`round ${round + 1}/${o.rounds}`)
  }
  const summary = summarise(samples)
  console.log(table(summary, cols))
  const out = o.out ?? `placement-${o.label.replace(/[^A-Za-z0-9_-]/g, "_")}-${Date.now()}.json`
  writeFileSync(out, JSON.stringify({ label: o.label, node: process.version, started: samples[0]?.at, targets: targets.map((t) => t.name), paths, rounds: o.rounds, summary, samples }, null, 1))
  console.error(`wrote ${out}`)
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e.message); process.exit(1) })
