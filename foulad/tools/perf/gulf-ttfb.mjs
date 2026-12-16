#!/usr/bin/env node
/**
 * Storefront time-to-first-byte from the Gulf (and Europe/US for comparison) through the free Globalping probe network
 * (https://globalping.io, no account; anonymous limit 250 probe tests per hour). GET requests only, a few dozen in total.
 *
 *   node gulf-ttfb.mjs [--out dir] [--repeat 1]
 *
 * One Globalping measurement per target; every target uses the SAME probes (the first measurement's probes are reused),
 * so per-probe differences are paired. Targets:
 *   - storefront pages (Cloudflare Worker, which calls the Store API on Railway in Amsterdam);
 *   - midad.sedra.one/health: answered by the Worker itself (no backend call) = client <-> Cloudflare colo baseline;
 *   - api.sedra.one/health: Railway's edge directly (ams), no Cloudflare = client <-> Amsterdam baseline.
 * Worker -> Railway share of a page's TTFB = page firstByte - Worker-only firstByte (same probe).
 * Colo comes from the cf-ray header suffix; the Railway edge from x-railway-edge.
 */
import fs from "node:fs"
import path from "node:path"

const argv = process.argv.slice(2)
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d }
const OUT = path.resolve(String(opt("out", path.join(path.dirname(new URL(import.meta.url).pathname), "perf-results/gulf"))))
const fail = (m) => { console.error(`[gulf] ${m}`); process.exit(2) }
if (/[\0\r\n]/.test(OUT)) fail("--out: invalid path")
const REPEAT = Number(opt("repeat", "1"))
if (!Number.isInteger(REPEAT) || REPEAT < 1 || REPEAT > 3) fail("--repeat must be 1, 2 or 3 (anonymous Globalping limit: 250 probe tests per hour)")
const API = "https://api.globalping.io/v1/measurements"
const LOCATIONS = [
  { country: "BH", limit: 2 }, { country: "AE", limit: 2 }, { country: "SA", limit: 2 }, { country: "KW", limit: 1 }, { country: "QA", limit: 1 }, { country: "OM", limit: 1 },
  { country: "DE", limit: 1 }, { country: "NL", limit: 1 }, { country: "GB", limit: 1 }, { country: "US", limit: 2 },
]
const GULF = ["BH", "AE", "SA", "KW", "QA", "OM"]
const TARGETS = [
  { name: "midad /health (Worker only)", host: "midad.sedra.one", path: "/health", kind: "edge" },
  { name: "midad.sedra.one /", host: "midad.sedra.one", path: "/", kind: "page" },
  { name: "market.sedra.one /", host: "market.sedra.one", path: "/", kind: "page" },
  { name: "foulad.sedra.one /", host: "foulad.sedra.one", path: "/", kind: "page" },
  { name: "sedra.one/fouladstore", host: "sedra.one", path: "/fouladstore", kind: "page" },
  { name: "api.sedra.one /health (Railway direct)", host: "api.sedra.one", path: "/health", kind: "origin" },
]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const UA = { "content-type": "application/json", "user-agent": "sedra-perf-bench/1" }

async function measure(t, locations) {
  const body = { type: "http", target: t.host, locations, measurementOptions: { protocol: "HTTPS", request: { method: "GET", path: t.path } } }
  const r = await fetch(API, { method: "POST", headers: UA, body: JSON.stringify(body) })
  const j = await r.json()
  if (!r.ok) throw new Error(`globalping ${r.status}: ${JSON.stringify(j).slice(0, 300)}`)
  for (let i = 0; i < 40; i++) {
    await sleep(1500)
    const m = await (await fetch(`${API}/${j.id}`, { headers: UA })).json()
    if (m.status !== "in-progress") return m
  }
  throw new Error(`measurement ${j.id} did not finish`)
}

const med = (a) => { const s = a.filter((x) => typeof x === "number").sort((x, y) => x - y); if (!s.length) return null; const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2) }

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const rows = []
  let probeSet = LOCATIONS
  for (let rep = 0; rep < REPEAT; rep++) {
    for (const t of TARGETS) {
      const m = await measure(t, probeSet)
      if (probeSet === LOCATIONS) probeSet = m.id // reuse exactly these probes for every other target
      for (const r of m.results) {
        const x = r.result ?? {}, h = x.headers ?? {}
        const ray = String(h["cf-ray"] ?? "")
        rows.push({
          rep, target: t.name, kind: t.kind, country: r.probe.country, city: r.probe.city, network: r.probe.network, asn: r.probe.asn,
          probe: `${r.probe.country}/${r.probe.city}/${r.probe.asn}`, status: x.statusCode ?? null, ...(x.timings ?? {}),
          ttfb: x.timings ? (x.timings.dns ?? 0) + (x.timings.tcp ?? 0) + (x.timings.tls ?? 0) + (x.timings.firstByte ?? 0) : null,
          colo: ray.includes("-") ? ray.split("-").pop() : null, railway_edge: h["x-railway-edge"] ?? null, cache: h["cf-cache-status"] ?? null, measurement: m.id,
        })
      }
      console.error(`[gulf] ${t.name}: ${m.results.length} probes (${m.id})`)
    }
  }
  fs.writeFileSync(path.join(OUT, "gulf-ttfb.json"), JSON.stringify({ at: new Date().toISOString(), rows }, null, 2))

  // Per country: medians of server time-to-first-byte (firstByte, request sent -> first byte) and full TTFB (incl. DNS/TCP/TLS).
  const countries = [...new Set(rows.map((r) => r.country))].sort((a, b) => (GULF.includes(b) - GULF.includes(a)) || a.localeCompare(b))
  const L = [`## Storefront TTFB by country (Globalping, ${new Date().toISOString().slice(0, 16)}Z, GET, medians in ms)`, ""]
  L.push("firstByte = request sent to first byte (excludes DNS/TCP/TLS); ttfb = DNS + TCP + TLS + firstByte (a first visit).", "")
  L.push(`| country | probes | colo | ${TARGETS.map((t) => t.name).join(" | ")} | Worker->Railway share of page firstByte |`)
  L.push(`|---|---:|---|${TARGETS.map(() => "---:").join("|")}|---:|`)
  for (const c of countries) {
    const rs = rows.filter((r) => r.country === c && r.status)
    const colos = [...new Set(rs.filter((r) => r.colo).map((r) => r.colo))].join(", ")
    const cell = (t) => { const x = rs.filter((r) => r.target === t.name); return `${med(x.map((r) => r.firstByte)) ?? "-"} / ${med(x.map((r) => r.ttfb)) ?? "-"}` }
    // Paired per probe: page firstByte - Worker-only firstByte, over all pages.
    const shares = []
    for (const r of rs.filter((x) => x.kind === "page")) {
      const e = rs.find((x) => x.kind === "edge" && x.probe === r.probe && x.rep === r.rep)
      if (e && r.firstByte) shares.push(Math.max(0, r.firstByte - e.firstByte) / r.firstByte)
    }
    L.push(`| ${c} | ${new Set(rs.map((r) => r.probe)).size} | ${colos || "-"} | ${TARGETS.map(cell).join(" | ")} | ${shares.length ? Math.round(med(shares.map((s) => s * 100))) + "%" : "-"} |`)
  }
  L.push("", "Cells: median firstByte / median full TTFB. Railway edge for api.sedra.one: " + [...new Set(rows.filter((r) => r.railway_edge).map((r) => r.railway_edge))].join(", "))
  const md = L.join("\n") + "\n"
  fs.writeFileSync(path.join(OUT, "gulf-ttfb.md"), md)
  console.log(md)
}
main().catch((e) => { console.error(`[gulf] ${e.message}`); process.exit(1) })
