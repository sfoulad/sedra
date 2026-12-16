#!/usr/bin/env node
/**
 * Sedra backend performance benchmark (local only). See foulad/docs/performance.md.
 *
 *   node bench.mjs setup   --template perf_base [--profile full|ci]       migrate + seed a template database once
 *   node bench.mjs run     --template perf_base --label baseline [...]    clone the template, start the production build
 *                                                                          under a production-like CPU/memory limit, run
 *                                                                          the workloads, write JSON + Markdown
 *   node bench.mjs gate    [--profile ci] [...]                           run + compare with thresholds.json (exit 1 on breach)
 *   node bench.mjs compare before.json after.json                         before/after Markdown table
 *   node bench.mjs serve   --template perf_base                           start the constrained server on a fresh clone (debugging)
 *
 * Common options (flags or environment):
 *   --backend <dir>     backend app whose .medusa/server build is benchmarked (default: foulad/apps/backend next to this file)
 *   --db-url <url>      PERF_DB_URL: Postgres server URL WITHOUT a database name (postgres://user:pass@127.0.0.1:5432)
 *   --template <name>   template database (default perf_base); runs use <template>_run, dropped afterwards
 *   --secrets <file>    PERF_SECRETS: seed secrets file (publishable keys, seeded platform-admin session); default <out>/../<template>.secrets.json
 *   --port <n>          server port (default 14500)
 *   --rps <n>           Store API requests per second, open loop (default 10)
 *   --duration <s>      seconds per measured phase (default 60)
 *   --admin-every <s>   phase B: one admin report round (finance, overview, health) every N seconds (default 15)
 *   --cpu-quota <pct>   CPU limit for the server, percent of one core (default 50 = Railway 0.5 vCPU)
 *   --memory-mb <n>     memory limit for the server (default 750 = Railway 0.75 GB)
 *   --node-options <s>  NODE_OPTIONS for the server (default "--max-old-space-size=384", as in production)
 *   --finance-scaling   days for the finance-versus-window-size calls before the main phases (default 1,3,7; "0" to skip)
 *   --out <dir>         results directory (default foulad/tools/perf/perf-results, git-ignored)
 *
 * Safety: refuses non-local database hosts, never reads REDIS_URL (in-memory event bus, like CI), points the health
 * report's external probes at the local server (SEDRA_PROBE_URLS) so no production site is contacted, and never prints
 * secrets. The server is started with NODE_ENV=production and per-run random signing secrets.
 */
import { spawn, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const cmd = argv[0]
const flag = (name, env, def) => {
  const i = argv.indexOf(`--${name}`)
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1]
  return (env && process.env[env]) || def
}
const PROFILES = {
  // Realistic production-sized dataset (about 2.5 minutes to seed).
  full: { PERF_BUSINESSES: "50", PERF_ORDERS: "20000", PERF_DAYS: "60", PERF_PRODUCTS: "30", PERF_AUDIT_ROWS: "20000" },
  // CI-sized dataset for the regression gate (about 30 seconds to seed).
  ci: { PERF_BUSINESSES: "20", PERF_ORDERS: "3000", PERF_DAYS: "60", PERF_PRODUCTS: "10", PERF_AUDIT_ROWS: "3000" },
}
/* Every value from flags or the environment is validated before use; nothing is ever passed to a shell. */
const fail = (m) => { console.error(`[perf] ${m}`); process.exit(2) }
const safePath = (name, v) => {
  const p = path.resolve(String(v))
  if (/[\0\r\n]/.test(p)) fail(`--${name}: invalid path`)
  return p
}
const num = (name, v, min, max, int = false) => {
  const n = Number(v)
  if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) fail(`--${name} must be ${int ? "an integer " : ""}between ${min} and ${max}`)
  return n
}
const pick = (name, v, re, what) => { const x = String(v); if (!re.test(x)) fail(`--${name}: ${what}`); return x }
function localDbUrl(v) {
  if (!v) return ""
  let u
  try { u = new URL(String(v)) } catch { fail("PERF_DB_URL is not a URL") }
  if (!["postgres:", "postgresql:"].includes(u.protocol)) fail("PERF_DB_URL must be a postgres:// URL")
  if (!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) fail("PERF_DB_URL must point at a database on this machine")
  if (u.pathname.replace(/\/$/, "") !== "" || u.search || u.hash) fail("PERF_DB_URL must not name a database or carry parameters")
  return `${u.protocol}//${u.username ? `${u.username}${u.password ? `:${u.password}` : ""}@` : ""}${u.host}`
}
const profile = pick("profile", flag("profile", "PERF_PROFILE", "full"), /^(full|ci)$/, "full or ci")
const backend = safePath("backend", flag("backend", "PERF_BACKEND", path.join(HERE, "../../apps/backend")))
const dbUrl = localDbUrl(flag("db-url", "PERF_DB_URL", ""))
const template = pick("template", flag("template", "PERF_TEMPLATE", profile === "ci" ? "perf_ci" : "perf_base"), /^[a-z][a-z0-9_]{0,40}$/, "lower-case letters, digits and _ (max 41)")
const out = safePath("out", flag("out", "PERF_OUT", path.join(HERE, "perf-results")))
const secretsFile = safePath("secrets", flag("secrets", "PERF_SECRETS", path.join(out, `${template}.secrets.json`)))
const port = num("port", flag("port", "PERF_PORT", "14500"), 1024, 65535, true)
const rps = num("rps", flag("rps", "PERF_RPS", profile === "ci" ? "5" : "10"), 0.1, 500)
const duration = num("duration", flag("duration", "PERF_DURATION", profile === "ci" ? "20" : "60"), 1, 3600)
const adminEvery = num("admin-every", flag("admin-every", "PERF_ADMIN_EVERY", profile === "ci" ? "10" : "15"), 1, 3600)
const cpuQuota = num("cpu-quota", flag("cpu-quota", "PERF_CPU_QUOTA", "50"), 1, 6400, true)
const memoryMb = num("memory-mb", flag("memory-mb", "PERF_MEMORY_MB", "750"), 64, 262144, true)
const nodeOptions = pick("node-options", flag("node-options", "PERF_NODE_OPTIONS", "--max-old-space-size=384"), /^(--[a-z0-9-]+(=[A-Za-z0-9_.,:-]+)?( |$))*$/, "space-separated --flag[=value] options only")
const label = pick("label", flag("label", "PERF_LABEL", "run"), /^[A-Za-z0-9._-]{1,60}$/, "letters, digits, . _ - (max 60)")
const scalingDays = String(flag("finance-scaling", "PERF_FINANCE_SCALING", "1,3,7")).split(",").map((d) => num("finance-scaling", d, 0, 1830, true)).filter((n) => n > 0)
const medusaBin = path.join(backend, "node_modules/@medusajs/cli/cli.js")
const requireBackend = () => {
  if (!fs.existsSync(path.join(backend, "package.json")) || !fs.existsSync(medusaBin)) fail(`--backend ${backend} is not a backend app with node_modules (@medusajs/cli missing)`)
}
const log = (...a) => console.log(`[perf ${new Date().toISOString().slice(11, 19)}]`, ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function requireLocalDb() {
  if (!dbUrl) throw new Error("Set PERF_DB_URL (or --db-url) to a local Postgres server URL without a database name")
  requireBackend()
  for (const k of Object.keys(process.env)) if (k.startsWith("RAILWAY_")) throw new Error(`Refusing to run with ${k} set`)
}
const pgClient = async (db = "postgres") => {
  const req = createRequire(path.join(backend, "package.json"))
  const { Client } = req("pg")
  const c = new Client({ connectionString: `${dbUrl}/${db}` })
  await c.connect()
  return c
}
async function sql(q, db, params = []) { const c = await pgClient(db); try { return (await c.query(q, params)).rows } finally { await c.end() } }
const ident = (s) => { if (!/^[a-z][a-z0-9_]{0,62}$/.test(s)) throw new Error(`bad database name ${s}`); return `"${s}"` }

/** Environment shared by every backend process (never REDIS_URL: in-memory modules, like CI). */
function baseEnv(db, extra = {}) {
  const env = { ...process.env, DATABASE_URL: `${dbUrl}/${db}`, MEDUSA_DISABLE_TELEMETRY: "true", DISABLE_MEDUSA_ADMIN: "true", ...extra }
  delete env.REDIS_URL
  for (const k of Object.keys(env)) if (k.startsWith("RAILWAY_")) delete env[k]
  return env
}
function run(cmdline, args, opts) {
  const r = spawnSync(cmdline, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 << 20, ...opts })
  if (r.status !== 0) {
    process.stderr.write((r.stdout ?? "").slice(-4000) + (r.stderr ?? "").slice(-4000))
    throw new Error(`${path.basename(args[1] ?? cmdline)} ${args.slice(2).join(" ")} failed (${r.status})`)
  }
  return r.stdout
}

/* ------------------------------------------------------------------------------------------------ setup */
async function setup() {
  requireLocalDb()
  fs.mkdirSync(out, { recursive: true })
  const exists = (await sql("select 1 from pg_database where datname = $1", "postgres", [template])).length
  if (exists && !argv.includes("--force")) { log(`template ${template} exists (use --force to rebuild)`); return }
  if (exists) await sql(`drop database ${ident(template)} with (force)`)
  await sql(`create database ${ident(template)}`)
  if (fs.existsSync(secretsFile)) fs.rmSync(secretsFile)
  const env = baseEnv(template, {
    NODE_ENV: "development", FOULAD_SEED_OUTPUT: secretsFile, FOULAD_SUPERADMIN_EMAILS: "superadmin@perf.example.com",
    NODE_PATH: path.join(backend, "node_modules"), PERF_ALLOW_ANY_DB: "1", ...PROFILES[profile],
  })
  const t0 = Date.now()
  log(`migrating ${template}`); run(process.execPath, [medusaBin, "db:migrate"], { cwd: backend, env })
  log("seeding demo businesses"); run(process.execPath, [medusaBin, "exec", "./src/scripts/seed-demo.ts"], { cwd: backend, env })
  log("seeded platform-admin session"); run(process.execPath, [medusaBin, "exec", "./src/scripts/ci-platform-admin-session.ts"], { cwd: backend, env })
  log(`seeding benchmark dataset (${profile})`)
  run(process.execPath, [medusaBin, "exec", path.relative(backend, path.join(HERE, "seed.ts"))], { cwd: backend, env })
  const [counts] = await sql(`select (select count(*) from "order")::int as orders, (select count(*) from foulad_tenant)::int as businesses, (select count(*) from product)::int as products, (select count(*) from foulad_vendor_order)::int as vendor_shares`, template)
  log(`template ${template} ready in ${Math.round((Date.now() - t0) / 1000)} s`, JSON.stringify(counts))
}

/* ------------------------------------------------------------------------------------------------ constrained server */
/**
 * Production-like limits. Preference: cgroup v2 via systemd-run, else cgroup v1 directories (containers where /sys/fs/cgroup
 * is writable), else taskset to one core (no memory limit; documented as the closest approximation).
 */
function constraint() {
  const quotaUs = Math.round(cpuQuota * 1000)
  const memBytes = memoryMb * 1048576
  // PATH lookup without a shell.
  const which = (b) => (process.env.PATH ?? "").split(path.delimiter).some((d) => { try { fs.accessSync(path.join(d, b), fs.constants.X_OK); return path.isAbsolute(d) } catch { return false } })
  if (which("systemd-run")) {
    // As root directly; elsewhere (GitHub-hosted runners) through passwordless sudo, dropping back to this user.
    const uid = process.getuid?.() ?? 0, gid = process.getgid?.() ?? 0
    for (const pre of uid === 0 ? [[]] : [["sudo", "-n", "-E"]]) {
      const base = [...pre, "systemd-run", "--scope", "--quiet", ...(uid === 0 ? [] : [`--uid=${uid}`, `--gid=${gid}`])]
      if (spawnSync(base[0], [...base.slice(1), "-p", "CPUQuota=50%", "true"]).status !== 0) continue
      const props = ["-p", `CPUQuota=${cpuQuota}%`, "-p", `MemoryMax=${memoryMb}M`, "-p", "MemorySwapMax=0"]
      return { method: `systemd-run scope: CPUQuota=${cpuQuota}% MemoryMax=${memoryMb}M`, wrap: (c, a) => [base[0], [...base.slice(1), ...props, c, ...a]], cleanup: () => true, memPeak: () => null }
    }
  }
  const v1 = "/sys/fs/cgroup"
  if (fs.existsSync(`${v1}/cpu/cpu.cfs_quota_us`) && fs.existsSync(`${v1}/memory`)) {
    try {
      // Nest under the memory cgroup we already run in, so outer limits still apply.
      const own = fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => /:memory:/.test(l))?.split(":")[2] ?? "/"
      if (!/^\/[A-Za-z0-9._\/-]*$/.test(own) || own.split("/").includes("..")) throw new Error("unexpected memory cgroup path")
      const name = `perf_bench_${process.pid}`
      const cpuDir = `${v1}/cpu/${name}`, memDir = `${v1}/memory${own === "/" ? "" : own}/${name}`
      fs.mkdirSync(cpuDir); fs.mkdirSync(memDir)
      fs.writeFileSync(`${cpuDir}/cpu.cfs_period_us`, "100000"); fs.writeFileSync(`${cpuDir}/cpu.cfs_quota_us`, String(quotaUs))
      fs.writeFileSync(`${memDir}/memory.limit_in_bytes`, String(memBytes))
      // No shell wrapper: the server is spawned directly and moved into both cgroups by PID right away (milliseconds,
      // long before it has booted or allocated anything significant); its future children inherit the cgroups.
      const wrap = (c, a) => [c, a]
      const attach = (pid) => { for (const d of [cpuDir, memDir]) fs.writeFileSync(path.join(d, "cgroup.procs"), String(pid)) }
      const cleanup = () => { for (const d of [cpuDir, memDir]) { try { if (fs.existsSync(d)) fs.rmdirSync(d) } catch {} } return !fs.existsSync(cpuDir) && !fs.existsSync(memDir) }
      const memPeak = () => { try { return Math.round(Number(fs.readFileSync(`${memDir}/memory.max_usage_in_bytes`, "utf8")) / 1048576) } catch { return null } }
      const throttled = () => { try { return Object.fromEntries(fs.readFileSync(`${cpuDir}/cpu.stat`, "utf8").trim().split("\n").map((l) => l.split(" ")).map(([k, v]) => [k, Number(v)])) } catch { return null } }
      return { method: `cgroup v1: cpu.cfs_quota_us=${quotaUs}/100000 (${cpuQuota}% of one core), memory.limit_in_bytes=${memoryMb} MB`, wrap, attach, cleanup, memPeak, throttled }
    } catch (e) { log(`cgroup v1 not usable (${e.message}); falling back`) }
  }
  if (which("taskset")) return { method: "taskset -c 0 (one full core, NO memory limit; approximation)", wrap: (c, a) => ["taskset", ["-c", "0", c, ...a]], cleanup: () => true, memPeak: () => null }
  return { method: "none (unconstrained; results are optimistic)", wrap: (c, a) => [c, a], cleanup: () => true, memPeak: () => null }
}

async function startServer(db, runDir) {
  const server = path.join(backend, ".medusa/server")
  if (!fs.existsSync(path.join(server, "medusa-config.js"))) throw new Error(`no production build at ${server}: run "npx medusa build" in ${backend} first`)
  const nm = path.join(server, "node_modules")
  if (!fs.existsSync(nm)) fs.symlinkSync(path.join(backend, "node_modules"), nm)
  const rnd = () => crypto.randomBytes(32).toString("hex")
  const env = baseEnv(db, {
    NODE_ENV: "production", PORT: String(port), JWT_SECRET: rnd(), COOKIE_SECRET: rnd(), SANDBOX_PAYMENT_WEBHOOK_SECRET: rnd(),
    SEDRA_SECRETS_KEY: process.env.SEDRA_SECRETS_KEY || crypto.randomBytes(32).toString("base64"), SEDRA_SECRETS_KEY_ID: process.env.SEDRA_SECRETS_KEY_ID || "perf",
    SEDRA_LOCAL_MEDIA: "1", MEDUSA_WORKER_MODE: "shared", DB_POOL_MAX: "5",
    STORE_CORS: "http://localhost", ADMIN_CORS: "http://localhost", AUTH_CORS: "http://localhost",
    // The health report probes public sites; point every probe at this local server instead.
    SEDRA_PROBE_URLS: `storefront_local=http://127.0.0.1:${port}/health,website_local=http://127.0.0.1:${port}/health`,
    FOULAD_SUPERADMIN_EMAILS: "superadmin@perf.example.com",
    NODE_OPTIONS: `${nodeOptions} --require ${path.join(HERE, "elmon.cjs")}`.trim(), PERF_ELMON_OUT: path.join(runDir, "elmon"),
  })
  // JWT_SECRET changes per run, but the seeded session's refresh token is an opaque database token, so it still works.
  log("migrating run database (this branch's migrations)")
  // Migrated like CI (development runtime): production-only one-time migration scripts (account hardening) would
  // otherwise remove the seeded test platform administrator the admin workloads sign in as.
  run(process.execPath, [medusaBin, "db:migrate"], { cwd: server, env: { ...env, NODE_ENV: "development", NODE_OPTIONS: "" } })
  const c = constraint()
  const [bin, args] = c.wrap(process.execPath, [medusaBin, "start"])
  const logFile = fs.openSync(path.join(runDir, "server.log"), "w")
  const child = spawn(bin, args, { cwd: server, env, stdio: ["ignore", logFile, logFile], detached: true, shell: false })
  if (c.attach) {
    try { c.attach(child.pid) } catch (e) { try { process.kill(-child.pid, "SIGKILL") } catch {} ; c.cleanup(); throw new Error(`could not move the server into its cgroups: ${e.message}`) }
  }
  const t0 = Date.now()
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited during boot (see ${path.join(runDir, "server.log")})`)
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break } catch {}
    if (Date.now() - t0 > 240_000) throw new Error("server did not become healthy in 240 s")
    await sleep(1000)
  }
  log(`server healthy after ${Math.round((Date.now() - t0) / 1000)} s under ${c.method}`)
  const stop = async () => {
    try { process.kill(-child.pid, "SIGTERM") } catch {}
    for (let i = 0; i < 20 && child.exitCode === null; i++) await sleep(250)
    try { process.kill(-child.pid, "SIGKILL") } catch {}
    // cgroup directories can only be removed once the killed process has fully left them.
    for (let i = 0; i < 20; i++) { await sleep(300); if (c.cleanup()) break }
  }
  return { child, constraint: c, bootMs: Date.now() - t0, stop }
}

/* ------------------------------------------------------------------------------------------------ workloads */
const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]) }
const stats = (arr) => ({ n: arr.length, p50: pct(arr, 50), p95: pct(arr, 95), p99: pct(arr, 99), max: arr.length ? Math.round(Math.max(...arr)) : null, mean: arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null })

async function timed(url, init = {}, timeoutMs = 60_000) {
  const t = performance.now()
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    const body = await r.arrayBuffer()
    // Error bodies are kept (short) so failures are diagnosable; they never contain credentials.
    return { ms: performance.now() - t, status: r.status, bytes: body.byteLength, body, error: r.status >= 400 ? Buffer.from(body).toString().slice(0, 160) : undefined }
  } catch (e) {
    return { ms: performance.now() - t, status: 0, error: String(e?.name === "TimeoutError" ? "timeout" : e?.message ?? e) }
  }
}

async function storeTargets(base, secrets) {
  const handles = ["midad-store", "foulad-market", "noqat"].filter((h) => secrets.tenants?.[h]?.publishable_key)
  const targets = []
  for (const h of handles) {
    const key = secrets.tenants[h].publishable_key
    const headers = { "x-publishable-api-key": key }
    const t = await timed(`${base}/store/sedra/tenant`, { headers })
    const region = t.status === 200 ? JSON.parse(Buffer.from(t.body).toString()).tenant.region_id : null
    const fields = "id,title,handle,subtitle,description,thumbnail,metadata,*categories,images.url,*options,*options.values,*variants.options,*variants.calculated_price,variants.inventory_quantity,variants.manage_inventory,variants.sku,variants.title"
    targets.push({ handle: h, headers, endpoints: [
      { name: "tenant", w: 2, path: "/store/sedra/tenant" },
      { name: "site", w: 2, path: "/store/sedra/site" },
      { name: "categories", w: 2, path: "/store/sedra/categories" },
      { name: "products", w: 3, path: `/store/products?${new URLSearchParams({ region_id: region ?? "", limit: "24", offset: "0", fields })}` },
      { name: "delivery_options", w: 1, path: "/store/sedra/delivery-options" },
    ] })
  }
  if (!targets.length) throw new Error("no storefront publishable keys in the secrets file")
  return targets
}

/** Open-loop Store API traffic at a fixed rate: latency is measured from the scheduled send time (no coordinated omission). */
async function storeLoad(base, targets, seconds, rate, samples) {
  const plan = []
  for (const t of targets) for (const e of t.endpoints) for (let i = 0; i < e.w; i++) plan.push({ t, e })
  const n = Math.round(seconds * rate)
  const start = performance.now()
  const inflight = []
  for (let i = 0; i < n; i++) {
    const due = start + (i * 1000) / rate
    const wait = due - performance.now()
    if (wait > 0) await sleep(wait)
    const { t, e } = plan[i % plan.length]
    inflight.push(timed(base + e.path, { headers: t.headers }, 30_000).then((r) => {
      samples.push({ at: Date.now(), endpoint: e.name, tenant: t.handle, ms: performance.now() - due, status: r.status, error: r.error?.slice(0, 80) })
    }))
  }
  await Promise.all(inflight)
}

async function adminToken(base, secrets) {
  const s = secrets.platform_admin_session
  if (!s?.refresh_token) throw new Error("no platform_admin_session in the secrets file (run setup)")
  // Never written back: every run starts from a fresh clone of the template, where this refresh token is unused.
  const r = await timed(`${base}/sedra/app/auth/refresh`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: s.refresh_token }) })
  const j = r.status === 200 ? JSON.parse(Buffer.from(r.body).toString()) : null
  if (!j?.access_token) throw new Error(`platform-admin refresh failed: HTTP ${r.status}`)
  return j.access_token
}

const ADMIN = [
  { name: "finance", path: "/sedra/app/admin/finance" },
  { name: "overview", path: "/sedra/app/admin/overview" },
  { name: "health", path: "/sedra/app/admin/health" },
]

function readElmon(runDir) {
  const files = fs.readdirSync(runDir).filter((f) => f.startsWith("elmon.") && f.endsWith(".jsonl"))
  const lines = []
  for (const f of files) for (const l of fs.readFileSync(path.join(runDir, f), "utf8").split("\n")) if (l) { try { lines.push(JSON.parse(l)) } catch {} }
  return lines.sort((a, b) => a.t - b.t)
}
function elWindow(lines, from, to) {
  const w = lines.filter((l) => l.t > from && l.t <= to + 1000)
  if (!w.length) return null
  return {
    seconds: w.length, el_max_ms: Math.max(...w.map((l) => l.el_max_ms)), el_p99_of_seconds_ms: pct(w.map((l) => l.el_p99_ms), 99), el_mean_ms: Math.round(w.reduce((a, l) => a + l.el_mean_ms, 0) / w.length * 10) / 10,
    seconds_with_el_over_100ms: w.filter((l) => l.el_max_ms > 100).length, cpu_ms: w.reduce((a, l) => a + l.cpu_ms, 0), cpu_pct_of_core: Math.round((w.reduce((a, l) => a + l.cpu_ms, 0) / w.reduce((a, l) => a + (l.dt_ms ?? 1000), 0)) * 100),
    rss_peak_mb: Math.max(...w.map((l) => l.rss_mb)), heap_peak_mb: Math.max(...w.map((l) => l.heap_mb)),
  }
}

async function bench() {
  requireLocalDb()
  const secrets = JSON.parse(fs.readFileSync(secretsFile, "utf8"))
  const runDb = `${template}_run`
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
  const runDir = path.join(out, `${label}-${stamp}`)
  fs.mkdirSync(runDir, { recursive: true })
  await sql(`drop database if exists ${ident(runDb)} with (force)`)
  await sql(`create database ${ident(runDb)} template ${ident(template)}`)
  const git = (a) => spawnSync("git", a, { cwd: backend, encoding: "utf8" }).stdout?.trim() || null
  const meta = {
    label, profile, commit: git(["rev-parse", "HEAD"]), branch: git(["rev-parse", "--abbrev-ref", "HEAD"]), node: process.version,
    rps, duration_s: duration, admin_every_s: adminEvery, cpu_quota_pct: cpuQuota, memory_mb: memoryMb, node_options: nodeOptions,
    dataset: (await sql(`select (select count(*) from "order")::int as orders, (select count(*) from "order" where created_at >= now() - interval '30 days')::int as orders_last_30d, (select count(*) from foulad_tenant)::int as businesses, (select count(*) from product)::int as products, (select count(*) from foulad_vendor_order)::int as vendor_shares, (select count(*) from foulad_billing_invoice)::int as invoices, (select count(*) from foulad_audit_log)::int as audit_rows`, runDb))[0],
  }
  let srv
  const cleanup = async () => { if (srv) await srv.stop(); srv = null; await sql(`drop database if exists ${ident(runDb)} with (force)`).catch(() => {}) }
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, async () => { await cleanup(); process.exit(130) })
  try {
    srv = await startServer(runDb, runDir)
    meta.constraint = srv.constraint.method
    meta.boot_ms = srv.bootMs
    const base = `http://127.0.0.1:${port}`
    const token = await adminToken(base, secrets)
    const auth = { authorization: `Bearer ${token}` }
    const targets = await storeTargets(base, secrets)
    const phases = {}

    // Phase 0: admin reports alone (cold first call, then warm), sequential, no other traffic.
    log("phase isolated: admin reports alone")
    const iso = { from: Date.now() }
    const isolated = {}
    const alive = () => srv.child.exitCode === null && srv.child.signalCode === null
    // Finance cost versus the number of orders in the report window (from/to), smallest first.
    phases.finance_scaling = []
    for (const days of scalingDays) {
      if (!alive()) break
      const to = new Date(), from = new Date(Date.now() - days * 864e5)
      const [{ n }] = await sql(`select count(*)::int as n from "order" where deleted_at is null and is_draft_order = false and created_at >= $1 and created_at < $2`, runDb, [from.toISOString(), to.toISOString()])
      const before = Date.now()
      const r = await timed(`${base}/sedra/app/admin/finance?from=${from.toISOString()}&to=${to.toISOString()}`, { headers: auth }, 120_000)
      await sleep(1200)
      const el = elWindow(readElmon(runDir), before - 1000, Date.now() - 1000)
      phases.finance_scaling.push({ days, orders_in_window: n, ms: Math.round(r.ms), status: r.status, cpu_ms: el?.cpu_ms ?? null, el_max_ms: el?.el_max_ms ?? null, rss_peak_mb: el?.rss_peak_mb ?? null, error: r.error })
      log(`finance over ${days} d (${n} orders): ${Math.round(r.ms)} ms, HTTP ${r.status}`)
      if (r.status !== 200) break
    }
    adminLoop: for (const a of ADMIN) {
      isolated[a.name] = []
      for (let i = 0; i < (a.name === "health" ? 1 : 3); i++) {
        const before = Date.now()
        const r = await timed(base + a.path, { headers: auth }, 120_000)
        await sleep(1200) // let the monitor close the second so CPU time is attributed to this call
        const el = elWindow(readElmon(runDir), before - 1000, Date.now() - 1000)
        isolated[a.name].push({ ms: Math.round(r.ms), status: r.status, bytes: r.bytes ?? 0, cpu_ms: el?.cpu_ms ?? null, el_max_ms: el?.el_max_ms ?? null, rss_peak_mb: el?.rss_peak_mb ?? null, error: r.error })
        if (!alive()) break adminLoop
        if (r.status === 0) break // a timed-out report is not repeated
      }
    }
    phases.isolated = { admin: isolated, process: elWindow(readElmon(runDir), iso.from, Date.now()) }
    const crash = () => {
      if (alive()) return null
      const tail = fs.readFileSync(path.join(runDir, "server.log"), "utf8").slice(-20000)
      return /heap out of memory/.test(tail) ? "V8 heap out of memory (--max-old-space-size limit)" : /Killed|OOM/i.test(tail) ? "killed (memory limit)" : `exited (${srv.child.exitCode ?? srv.child.signalCode})`
    }
    // A report the client gave up on keeps running on the server: wait until it is idle again so phase A is clean.
    const idleFrom = Date.now()
    for (;;) {
      const last = readElmon(runDir).slice(-3)
      if (last.length === 3 && last.every((l) => l.cpu_ms / (l.dt_ms || 1000) < 0.15)) break
      if (!alive() || Date.now() - idleFrom > 600_000) break
      await sleep(1000)
    }
    meta.idle_wait_s = Math.round((Date.now() - idleFrom) / 1000)
    if (meta.idle_wait_s > 5) log(`waited ${meta.idle_wait_s} s for the server to finish abandoned admin work`)

    if (crash()) {
      log(`server crashed during or after the isolated admin phase: ${crash()}`)
      const result = { meta: { ...meta, finished_at: new Date().toISOString(), server_crashed: crash(), rss_peak_mb: Math.max(0, ...readElmon(runDir).map((l) => l.rss_mb)), cgroup_memory_peak_mb: srv.constraint.memPeak() }, phases }
      fs.writeFileSync(path.join(runDir, "result.json"), JSON.stringify(result, null, 2))
      fs.writeFileSync(path.join(runDir, "summary.md"), markdown(result))
      console.log(markdown(result))
      return { result, runDir }
    }


    log(`warm-up: 10 s of Store API traffic at ${rps} rps`)
    await storeLoad(base, targets, 10, rps, [])

    log(`phase A: Store API only, ${duration} s at ${rps} rps`)
    const a = { from: Date.now(), samples: [] }
    await storeLoad(base, targets, duration, rps, a.samples)
    a.to = Date.now()

    log(`phase B: Store API + admin reports every ${adminEvery} s, ${duration} s`)
    const b = { from: Date.now(), samples: [], admin: [] }
    let stopAdmin = false
    const adminLoop = (async () => {
      while (!stopAdmin) {
        const roundStart = Date.now()
        await Promise.all(ADMIN.map(async (x) => {
          const r = await timed(base + x.path, { headers: auth }, 120_000)
          b.admin.push({ at: roundStart, endpoint: x.name, ms: Math.round(r.ms), status: r.status, error: r.error })
        }))
        while (!stopAdmin && Date.now() - roundStart < adminEvery * 1000) await sleep(200)
      }
    })()
    await storeLoad(base, targets, duration, rps, b.samples)
    b.to = Date.now()
    stopAdmin = true
    await adminLoop

    await sleep(1500)
    const el = readElmon(runDir)
    const summarize = (p) => {
      const ok = p.samples.filter((s) => s.status >= 200 && s.status < 400)
      const byEndpoint = {}
      for (const s of p.samples) (byEndpoint[s.endpoint] ??= []).push(s.ms)
      return {
        store: { ...stats(p.samples.map((s) => s.ms)), errors: p.samples.length - ok.length, timeouts: p.samples.filter((s) => s.error === "timeout").length, error_examples: [...new Set(p.samples.filter((s) => !(s.status >= 200 && s.status < 400)).map((s) => `${s.endpoint}:${s.status}${s.error ? ":" + s.error.slice(0, 40) : ""}`))].slice(0, 5) },
        store_by_endpoint: Object.fromEntries(Object.entries(byEndpoint).map(([k, v]) => [k, stats(v)])),
        process: elWindow(el, p.from, p.to),
      }
    }
    phases.store_only = summarize(a)
    phases.store_with_admin = summarize(b)
    const byAdmin = {}
    for (const x of b.admin) (byAdmin[x.endpoint] ??= []).push(x)
    phases.store_with_admin.admin = Object.fromEntries(Object.entries(byAdmin).map(([k, v]) => [k, { ...stats(v.map((x) => x.ms)), errors: v.filter((x) => x.status !== 200).length, statuses: [...new Set(v.map((x) => x.status))] }]))
    // Store requests that overlapped a finance call (sent while one was running).
    const fin = b.admin.filter((x) => x.endpoint === "finance").map((x) => [x.at, x.at + x.ms])
    const during = b.samples.filter((s) => fin.some(([f, t]) => s.at - s.ms >= f && s.at - s.ms <= t))
    phases.store_with_admin.store_during_finance = stats(during.map((s) => s.ms))

    const result = {
      meta: { ...meta, finished_at: new Date().toISOString(), server_crashed: crash(), rss_peak_mb: Math.max(0, ...el.map((l) => l.rss_mb)), cgroup_memory_peak_mb: srv.constraint.memPeak(), cpu_throttling: srv.constraint.throttled?.() ?? null },
      phases,
    }
    fs.writeFileSync(path.join(runDir, "result.json"), JSON.stringify(result, null, 2))
    fs.writeFileSync(path.join(runDir, "summary.md"), markdown(result))
    fs.writeFileSync(path.join(runDir, "samples.json"), JSON.stringify({ store_only: a.samples, store_with_admin: b.samples, admin: b.admin }))
    console.log(markdown(result))
    log(`results: ${runDir}`)
    return { result, runDir }
  } finally {
    await cleanup()
  }
}

/* ------------------------------------------------------------------------------------------------ reporting */
const f = (v, u = "") => (v === null || v === undefined ? "-" : `${v}${u}`)
function markdown(r) {
  const m = r.meta, p = r.phases
  const L = []
  L.push(`## Sedra benchmark: ${m.label}`, "")
  L.push(`Commit \`${(m.commit ?? "").slice(0, 10)}\` (${m.branch}), profile **${m.profile}**, Node ${m.node}. Server: NODE_ENV=production, NODE_OPTIONS=\`${m.node_options}\`, ${m.constraint}. Boot ${Math.round(m.boot_ms / 1000)} s.`)
  L.push(`Dataset: ${m.dataset.orders} orders (${m.dataset.orders_last_30d} in the last 30 days), ${m.dataset.businesses} businesses, ${m.dataset.products} products, ${m.dataset.vendor_shares} vendor shares, ${m.dataset.invoices} invoices, ${m.dataset.audit_rows} audit rows.`)
  L.push(`Load: ${m.rps} Store API req/s open loop, ${m.duration_s} s per phase; admin round (finance + overview + health) every ${m.admin_every_s} s in phase B. Peak RSS ${f(m.rss_peak_mb, " MB")} (cgroup peak ${f(m.cgroup_memory_peak_mb, " MB")}).`, "")
  if (p.finance_scaling?.length) {
    L.push("### Finance report versus orders in the window (alone)", "", "| window | orders in window | ms | CPU ms | max event-loop delay ms | RSS MB | status |", "|---|---:|---:|---:|---:|---:|---|")
    for (const x of p.finance_scaling) L.push(`| ${x.days} d | ${x.orders_in_window} | ${x.ms} | ${f(x.cpu_ms)} | ${f(x.el_max_ms)} | ${f(x.rss_peak_mb)} | ${x.status}${x.error ? " " + x.error.slice(0, 60) : ""} |`)
    L.push("")
  }
  L.push("### Admin reports alone, default 30-day window (sequential, no other traffic)", "", "| report | call | ms | CPU ms | max event-loop delay ms | status |", "|---|---|---:|---:|---:|---|")
  for (const [k, v] of Object.entries(p.isolated.admin)) v.forEach((c, i) => L.push(`| ${k} | ${i === 0 ? "cold" : `warm ${i}`} | ${c.ms} | ${f(c.cpu_ms)} | ${f(c.el_max_ms)} | ${c.status}${c.error ? " " + c.error : ""} |`))
  if (m.server_crashed) L.push("", `**The server crashed: ${m.server_crashed}.** Later phases were ${p.store_only ? "run against a dead server (errors)" : "skipped"}.`)
  if (!p.store_only) return L.join("\n") + "\n"
  L.push("", "### Store API latency (ms, measured from scheduled send time)", "", "| phase | n | p50 | p95 | p99 | max | errors | of which 30 s timeouts |", "|---|---:|---:|---:|---:|---:|---:|---:|")
  for (const [name, k] of [["A: Store only", "store_only"], ["B: Store + admin reports", "store_with_admin"]]) { const s = p[k].store; L.push(`| ${name} | ${s.n} | ${s.p50} | ${s.p95} | ${s.p99} | ${s.max} | ${s.errors} | ${s.timeouts} |`) }
  const d = p.store_with_admin.store_during_finance
  L.push(`| B: requests sent while finance ran | ${d.n} | ${f(d.p50)} | ${f(d.p95)} | ${f(d.p99)} | ${f(d.max)} | | |`)
  L.push("", "| endpoint | A p50 | A p95 | B p50 | B p95 | B max |", "|---|---:|---:|---:|---:|---:|")
  for (const k of Object.keys(p.store_only.store_by_endpoint)) { const A = p.store_only.store_by_endpoint[k], B = p.store_with_admin.store_by_endpoint[k] ?? {}; L.push(`| ${k} | ${A.p50} | ${A.p95} | ${f(B.p50)} | ${f(B.p95)} | ${f(B.max)} |`) }
  L.push("", "### Admin reports under Store load (phase B)", "", "| report | n | p50 | p95 | max | errors |", "|---|---:|---:|---:|---:|---:|")
  for (const [k, v] of Object.entries(p.store_with_admin.admin ?? {})) L.push(`| ${k} | ${v.n} | ${v.p50} | ${v.p95} | ${v.max} | ${v.errors} |`)
  L.push("", "### Server process (event loop, CPU, memory)", "", "| phase | max event-loop delay ms | p99 of per-second p99 ms | seconds with delay > 100 ms | CPU % of one core | RSS peak MB |", "|---|---:|---:|---:|---:|---:|")
  for (const [name, k] of [["A", "store_only"], ["B", "store_with_admin"]]) { const e = p[k].process ?? {}; L.push(`| ${name} | ${f(e.el_max_ms)} | ${f(e.el_p99_of_seconds_ms)} | ${f(e.seconds_with_el_over_100ms)}/${f(e.seconds)} | ${f(e.cpu_pct_of_core)} | ${f(e.rss_peak_mb)} |`) }
  return L.join("\n") + "\n"
}

function compare(aFile, bFile) {
  const A = JSON.parse(fs.readFileSync(aFile, "utf8")), B = JSON.parse(fs.readFileSync(bFile, "utf8"))
  const rows = [
    ["finance alone, warm (ms)", (r) => r.phases.isolated?.admin?.finance?.[1]?.ms],
    ["finance alone, warm CPU (ms)", (r) => r.phases.isolated?.admin?.finance?.[1]?.cpu_ms],
    ["finance alone, cold (ms)", (r) => r.phases.isolated?.admin?.finance?.[0]?.ms],
    ["overview alone, warm (ms)", (r) => r.phases.isolated?.admin?.overview?.[1]?.ms],
    ["health alone (ms)", (r) => r.phases.isolated?.admin?.health?.[0]?.ms],
    ["A store p50 (ms)", (r) => r.phases.store_only?.store?.p50],
    ["A store p95 (ms)", (r) => r.phases.store_only?.store?.p95],
    ["A store p99 (ms)", (r) => r.phases.store_only?.store?.p99],
    ["B store p50 (ms)", (r) => r.phases.store_with_admin?.store?.p50],
    ["B store p95 (ms)", (r) => r.phases.store_with_admin?.store?.p95],
    ["B store p99 (ms)", (r) => r.phases.store_with_admin?.store?.p99],
    ["B store max (ms)", (r) => r.phases.store_with_admin?.store?.max],
    ["B store p95 while finance ran (ms)", (r) => r.phases.store_with_admin?.store_during_finance?.p95],
    ["B finance p50 under load (ms)", (r) => r.phases.store_with_admin?.admin?.finance?.p50],
    ["B overview p50 under load (ms)", (r) => r.phases.store_with_admin?.admin?.overview?.p50],
    ["B max event-loop delay (ms)", (r) => r.phases.store_with_admin?.process?.el_max_ms],
    ["B CPU % of one core", (r) => r.phases.store_with_admin?.process?.cpu_pct_of_core],
    ["errors (A + B store)", (r) => r.phases.store_only ? r.phases.store_only.store.errors + r.phases.store_with_admin.store.errors : null],
    ["server crashed", (r) => r.meta.server_crashed ?? "no"],
    ...[1, 3, 7].map((d) => [`finance ${d}-day window alone (ms)`, (r) => r.phases.finance_scaling?.find((x) => x.days === d)?.ms]),
    ["peak RSS (MB)", (r) => r.meta.rss_peak_mb],
  ]
  const L = [`| metric | ${A.meta.label} (\`${(A.meta.commit ?? "").slice(0, 8)}\`) | ${B.meta.label} (\`${(B.meta.commit ?? "").slice(0, 8)}\`) | change |`, "|---|---:|---:|---:|"]
  for (const [n, g] of rows) {
    const a = g(A), b = g(B)
    const ch = typeof a === "number" && typeof b === "number" && a ? `${b - a >= 0 ? "+" : ""}${Math.round(((b - a) / a) * 100)}%` : "-"
    L.push(`| ${n} | ${f(a)} | ${f(b)} | ${ch} |`)
  }
  return L.join("\n") + "\n"
}

/* ------------------------------------------------------------------------------------------------ gate */
function gate(result) {
  const th = JSON.parse(fs.readFileSync(path.join(HERE, "thresholds.json"), "utf8"))[profile]
  if (!th) throw new Error(`no thresholds for profile ${profile}`)
  const p = result.phases
  if (result.meta.server_crashed) { console.log(`| server stayed up | crashed: ${result.meta.server_crashed} | - | FAIL |`); return 1 }
  const checks = [
    ["finance alone, warm (ms)", p.isolated.admin.finance?.[1]?.ms, th.finance_warm_ms],
    ["overview alone, warm (ms)", p.isolated.admin.overview?.[1]?.ms, th.overview_warm_ms],
    ["store p95, store only (ms)", p.store_only.store.p95, th.store_p95_ms],
    ["store p95 while admin reports run (ms)", p.store_with_admin.store.p95, th.store_p95_with_admin_ms],
    ["max event-loop delay with admin (ms)", p.store_with_admin.process?.el_max_ms, th.el_max_ms],
    ["store errors", p.store_only.store.errors + p.store_with_admin.store.errors, th.store_errors],
    ["admin errors", Object.values(p.store_with_admin.admin ?? {}).reduce((s, v) => s + v.errors, 0) + Object.values(p.isolated.admin).flat().filter((c) => c.status !== 200).length, th.admin_errors],
  ]
  let failed = 0
  console.log("\n| gate check | measured | threshold | result |\n|---|---:|---:|---|")
  for (const [n, v, max] of checks) {
    if (max === undefined) continue
    const ok = typeof v === "number" && v <= max
    if (!ok) failed++
    console.log(`| ${n} | ${f(v)} | ${max} | ${ok ? "pass" : "FAIL"} |`)
  }
  return failed
}

async function main() {
  if (cmd === "setup") return setup()
  if (cmd === "run") return void (await bench())
  if (cmd === "gate") {
    await setup()
    const { result } = await bench()
    const failed = gate(result)
    if (failed) { console.error(`${failed} performance gate check(s) failed`); process.exit(1) }
    return
  }
  if (cmd === "serve") {
    // Debugging aid: the same constrained server on a fresh clone, until Ctrl-C.
    requireLocalDb()
    const runDb = `${template}_run`, runDir = path.join(out, `serve-${Date.now()}`)
    fs.mkdirSync(runDir, { recursive: true })
    await sql(`drop database if exists ${ident(runDb)} with (force)`)
    await sql(`create database ${ident(runDb)} template ${ident(template)}`)
    const srv = await startServer(runDb, runDir)
    log(`serving http://127.0.0.1:${port} (logs in ${runDir}); Ctrl-C to stop`)
    const stop = async () => { await srv.stop(); await sql(`drop database if exists ${ident(runDb)} with (force)`).catch(() => {}); process.exit(0) }
    process.once("SIGINT", stop); process.once("SIGTERM", stop)
    return new Promise(() => {})
  }
  if (cmd === "compare") return void console.log(compare(safePath("compare", argv[1] ?? fail("compare needs two result.json files")), safePath("compare", argv[2] ?? fail("compare needs two result.json files"))))
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 33).join("\n"))
  process.exit(cmd ? 2 : 0)
}
main().catch((e) => { console.error(`[perf] ${e.message}`); process.exit(1) })
