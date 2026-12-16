import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { getSite, publish, unpublish, republish } from "../../src/lib/foulad/website"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { spawn } from "child_process"
import fs from "fs"
import path from "path"

jest.setTimeout(600 * 1000)

/**
 * Local load measurement of the live storefront gate (GET /store/sedra/storefront-state) and the tenant read, over HTTP
 * against a local Postgres. NOT part of CI (it lives outside integration-tests/http, which the integration runner globs).
 * Needs pg_stat_statements (shared_preload_libraries) and a superuser to count the SQL statements a call runs.
 *
 *   DB_HOST=127.0.0.1 DB_PORT=5432 DB_USERNAME=sedra DB_PASSWORD=sedra TEST_TYPE=integration:http \
 *   NODE_OPTIONS=--experimental-vm-modules SEDRA_IT_DB_NAME=sf_bench \
 *   node_modules/.bin/jest --runInBand --forceExit --testMatch '**\/integration-tests/bench/*.spec.ts' storefront-state-load
 *
 * Prints one JSON line per scenario: latency p50/p95/p99 (client side, includes the local HTTP stack), throughput, and
 * SQL statements per call (pg_stat_statements delta divided by calls). One machine runs the client, Core and Postgres,
 * so this is a relative, local figure only: it is no statement about staging or production capacity.
 *
 * Extended opt-in measurements for PR 365 (N-C single flight staleness, B5 gate cost at 1/16/64 concurrent, shared IP,
 * STATE_MAX_CONCURRENT): add BENCH_N365=1 (plus BENCH_POOL_MAX=5 to cap the knex pool like production's DB_POOL_MAX default).
 * The load comes from a separate process (bench/load-client.js) so Core's CPU is measured without the client. Prints
 * `BENCH365 {json}` lines. Local, single container: not a staging or production figure.
 */
const TENANTS = 8
const SEQUENTIAL = 300
const CONCURRENCY = 16
const CONCURRENT_CALLS = 1600

const pct = (xs: number[], p: number) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("storefront gate load (local)", () => {
      const keys: string[] = []
      const H = (pk: string) => ({ headers: { "x-publishable-api-key": pk }, validateStatus: () => true })
      let pg: any

      const stat = async () => {
        const r = await pg.raw("select coalesce(sum(calls),0)::bigint as calls from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database()) and query not ilike '%pg_stat_statements%'")
        return Number(r.rows[0].calls)
      }
      async function scenario(name: string, path: string, opts: { concurrent: boolean }) {
        const calls = opts.concurrent ? CONCURRENT_CALLS : SEQUENTIAL
        for (let i = 0; i < 40; i++) await api.get(path, H(keys[i % keys.length]))
        await pg.raw("select pg_stat_statements_reset()")
        const before = await stat()
        const lat: number[] = []
        const codes: Record<string, number> = {}
        let next = 0
        const t0 = process.hrtime.bigint()
        const worker = async () => {
          for (;;) {
            const i = next++
            if (i >= calls) return
            const s = process.hrtime.bigint()
            const r = await api.get(path, H(keys[i % keys.length]))
            lat.push(Number(process.hrtime.bigint() - s) / 1e6)
            codes[r.status] = (codes[r.status] ?? 0) + 1
          }
        }
        await Promise.all(Array.from({ length: opts.concurrent ? CONCURRENCY : 1 }, worker))
        const wall = Number(process.hrtime.bigint() - t0) / 1e9
        const sql = (await stat()) - before
        const row = { scenario: name, path, concurrency: opts.concurrent ? CONCURRENCY : 1, calls, status: codes, p50_ms: +pct(lat, 50).toFixed(1), p95_ms: +pct(lat, 95).toFixed(1), p99_ms: +pct(lat, 99).toFixed(1), calls_per_s: +(calls / wall).toFixed(0), sql_statements_per_call: +(sql / calls).toFixed(2) }
        console.log("BENCH " + JSON.stringify(row))
        if (process.env.BENCH_STATEMENTS === "1" && !opts.concurrent) {
          const top = await pg.raw("select calls, left(regexp_replace(query, '\\s+', ' ', 'g'), 110) as q from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database()) and query not ilike '%pg_stat_statements%' order by calls desc limit 12")
          for (const t of top.rows) console.log(`BENCH-SQL ${name}: ${(Number(t.calls) / calls).toFixed(2)}/call ${t.q}`)
        }
        expect(codes["200"]).toBe(calls)
      }

      beforeAll(async () => {
        const c = getContainer()
        pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        await pg.raw("create extension if not exists pg_stat_statements")
        for (let i = 0; i < TENANTS; i++) {
          const b: any = await provisionTenant(c, { handle: `load-${i}`, name: `Load ${i}` })
          await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: b.tenant.id, key: "features.website_publishing", value: true, reason: "bench", granted_by: "bench" })
          await getSite(c, b.tenant.id)
          await publish(c, b.tenant.id, "bench", "first", false)
          keys.push(b.publishable_key)
        }
      })

      const EXT = process.env.BENCH_N365 === "1"
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
      const now = () => performance.timeOrigin + performance.now()
      const q = (xs: number[], p: number) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] : null)
      const out = (o: any) => console.log("BENCH365 " + JSON.stringify(o))
      const base = () => (api as any).defaults.baseURL as string

      function client(a: any): Promise<any> {
        return new Promise((resolve, reject) => {
          const ch = spawn(process.execPath, [path.join(__dirname, "load-client.js"), JSON.stringify({ base: base(), ...a })])
          let buf = ""
          ch.stdout.on("data", (d) => (buf += d))
          ch.on("close", () => { try { resolve(JSON.parse(buf)) } catch (e) { reject(new Error("client output: " + buf.slice(0, 200))) } })
        })
      }
      const pgCpu = () => {
        let ticks = 0
        for (const d of fs.readdirSync("/proc")) {
          if (!/^\d+$/.test(d)) continue
          try {
            if (fs.readFileSync(`/proc/${d}/comm`, "utf8").trim() !== "postgres") continue
            const f = fs.readFileSync(`/proc/${d}/stat`, "utf8").replace(/^.*\) /, "").split(" ")
            ticks += Number(f[11]) + Number(f[12])
          } catch {}
        }
        return ticks / 100
      }
      /** Runs a client load and returns latency, SQL per call, Core CPU, Postgres CPU and pool use over the run. */
      async function measured(a: any) {
        const { Client } = require("pg")
        const mon = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: (await pg.raw("select current_database() d")).rows[0].d })
        await mon.connect()
        await pg.raw("select pg_stat_statements_reset()")
        const s0 = await stat()
        const pool = pg.client.pool
        let usedMax = 0, pendMax = 0, dbTotalMax = 0, dbActiveMax = 0
        const timer = setInterval(() => { usedMax = Math.max(usedMax, pool.numUsed()); pendMax = Math.max(pendMax, pool.numPendingAcquires()) }, 5)
        const dbTimer = setInterval(async () => { try { const r = await mon.query("select count(*)::int total, count(*) filter (where state='active')::int active from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()"); dbTotalMax = Math.max(dbTotalMax, r.rows[0].total); dbActiveMax = Math.max(dbActiveMax, r.rows[0].active) } catch {} }, 25)
        const cpu0 = process.cpuUsage(), pgc0 = pgCpu()
        const r = await client(a)
        const cpu = process.cpuUsage(cpu0), pgc = pgCpu() - pgc0
        clearInterval(timer); clearInterval(dbTimer)
        const sql = (await stat()) - s0
        await mon.end()
        return {
          path: a.path, concurrency: a.concurrency, calls: r.calls, codes: r.codes, p50_ms: +q(r.lat, 50)!.toFixed(1), p95_ms: +q(r.lat, 95)!.toFixed(1), p99_ms: +q(r.lat, 99)!.toFixed(1), max_ms: +Math.max(...r.lat).toFixed(1),
          calls_per_s: +(r.calls / r.wall_s).toFixed(0), sql_per_call: +(sql / r.calls).toFixed(2),
          core_cpu_cores: +(((cpu.user + cpu.system) / 1e6) / r.wall_s).toFixed(2), postgres_cpu_cores: +(pgc / r.wall_s).toFixed(2),
          knex_pool: { max: pool.max, used_peak: usedMax, pending_peak: pendMax }, db_connections_peak: dbTotalMax, db_active_peak: dbActiveMax, lat: r.lat,
        }
      }
      const strip = (o: any) => { const { lat, ...rest } = o; return rest }

      const itExt = EXT ? it : it.skip
      itExt("N365: B5 gate cost at 1, 16 and 64 concurrent (cheap form, 8 businesses, and one business)", async () => {
        if (process.env.BENCH_POOL_MAX) pg.client.pool.max = Number(process.env.BENCH_POOL_MAX)
        const gate = "/store/sedra/storefront-state?stamp=0"
        await client({ path: gate, keys, calls: 100, concurrency: 8 })
        {
          // Idle baseline with the same samplers running: what Core and Postgres cost with no load at all.
          const t0 = Date.now(), c0 = process.cpuUsage(), p0 = pgCpu()
          const tick = setInterval(() => pg.client.pool.numUsed(), 5)
          await sleep(5000)
          clearInterval(tick)
          const dt = (Date.now() - t0) / 1000
          const cu = process.cpuUsage(c0)
          out({ b5: "idle baseline (5 s, no requests)", core_cpu_cores: +(((cu.user + cu.system) / 1e6) / dt).toFixed(2), postgres_cpu_cores: +((pgCpu() - p0) / dt).toFixed(2) })
        }
        for (const [c, n] of [[1, 400], [16, 3200], [64, 6400]] as const) out({ b5: "gate 8 businesses", ...strip(await measured({ path: gate, keys, calls: n, concurrency: c })) })
        for (const [c, n] of [[1, 400], [16, 3200], [64, 6400]] as const) out({ b5: "gate 1 business (single flight shares most)", ...strip(await measured({ path: gate, keys: [keys[0]], calls: n, concurrency: c })) })
        out({ b5: "tenant read (what the Worker also sends), 8 businesses", ...strip(await measured({ path: "/store/sedra/tenant", keys, calls: 1600, concurrency: 16 })) })
      })

      itExt("N365: shared IP, signed and unsigned, and the 503 behaviour", async () => {
        const secret = "bench-storefront-ip-secret-0123456789abcdef"
        process.env.SEDRA_STOREFRONT_IP_SECRET = secret
        const SHARED = ["198.51.100.7"]
        const MANY = Array.from({ length: 200 }, (_, i) => `203.0.113.${i + 1}`)
        const run = async (name: string, k: string, pth: string, calls: number, sign: any) => out({ shared_ip: name, ...strip(await measured({ path: pth, keys: [k], calls, concurrency: 16, sign })) })
        // One business and one publishable key per scenario: the per-key limiter state is per key.
        await run("tenant read, unsigned, one egress address, 3600 reads in one minute", keys[0], "/store/sedra/tenant", 3600, undefined)
        await run("tenant read, signed, 200 shoppers behind ONE ip, 3600 reads", keys[1], "/store/sedra/tenant", 3600, { secret, ips: SHARED })
        await run("tenant read, signed, 200 different shopper ips, 3600 reads", keys[2], "/store/sedra/tenant", 3600, { secret, ips: MANY })
        await run("tenant read ?stamp=1, signed, ONE ip, 120 reads", keys[3], "/store/sedra/tenant?stamp=1", 120, { secret, ips: SHARED })
        await run("tenant read ?stamp=1, signed, 200 different ips, 120 reads", keys[4], "/store/sedra/tenant?stamp=1", 120, { secret, ips: MANY })
        await run("tenant read ?stamp=1, unsigned, 120 reads", keys[5], "/store/sedra/tenant?stamp=1", 120, undefined)
        await run("gate, unsigned, one egress address, 3600 reads", keys[6], "/store/sedra/storefront-state?stamp=0", 3600, undefined)
        await run("gate, signed, ONE shopper ip, 3600 reads", keys[7], "/store/sedra/storefront-state?stamp=0", 3600, { secret, ips: SHARED })
        delete process.env.SEDRA_STOREFRONT_IP_SECRET
      })

      itExt("N365: STATE_MAX_CONCURRENT=64, natural and with an injected 300 ms and 1700 ms computation", async () => {
        const c = getContainer()
        const extra: string[] = [...keys]
        for (let i = keys.length; i < 80; i++) extra.push(((await provisionTenant(c, { handle: `load-${i}`, name: `Load ${i}` })) as any).publishable_key)
        const gate = "/store/sedra/storefront-state?stamp=0"
        out({ busy: "natural, 80 businesses, 128 concurrent clients, 6400 calls (no injected delay)", ...strip(await measured({ path: gate, keys: extra, calls: 6400, concurrency: 128 })) })
        const web: any = c.resolve(WEBSITE_MODULE)
        const orig = web.listWebsites.bind(web)
        for (const ms of [300, 1700]) {
          web.listWebsites = async (...a: any[]) => { const r = await orig(...a); if (a[1]?.select) await sleep(ms); return r }
          const r = await client({ path: gate, keys: extra, calls: 80, concurrency: 80 })
          out({ busy: `injected ${ms} ms per computation, 80 requests for 80 different businesses at once`, codes: r.codes, p50_ms: +q(r.lat, 50)!.toFixed(0), max_ms: +Math.max(...r.lat).toFixed(0) })
          await sleep(ms + 400)
          const same = await client({ path: gate, keys: [extra[0]], calls: 80, concurrency: 80 })
          out({ busy: `injected ${ms} ms, 80 requests for ONE business at once (single flight)`, codes: same.codes, max_ms: +Math.max(...same.lat).toFixed(0) })
          await sleep(ms + 400)
        }
        web.listWebsites = orig
      })

      itExt("N365: N-C trailing single flight, natural (16 readers) and with an injected slow computation; checkout refusal time", async () => {
        const c = getContainer()
        const gate = "/store/sedra/storefront-state?stamp=0"
        const tenantId = (await c.resolve(TENANT_MODULE).listTenants({ handle: "load-0" }))[0].id
        const key = keys[0]
        // A cart and payment collection of this business, to time the checkout refusal.
        const owner = { type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "owner" as const } }
        const mk: any = await invokeCapability(c, owner, { capability: "catalog.products.create", tenant: "load-0", input: { title: "Bench mug", status: "published", variants: [{ price: 3.5, initial_stock: 50 }] }, idempotency_key: `bench-nc-${Date.now()}` }, { channel: "app" })
        const { data: [prod] } = await c.resolve("query").graph({ entity: "product", fields: ["variants.id"], filters: { id: mk.data.id } })
        const h = H(key)
        const region = (await api.get("/store/regions", h)).data.regions[0].id
        const cart = (await api.post("/store/carts", { region_id: region, email: "bench@sedra-it.invalid", items: [{ variant_id: prod.variants[0].id, quantity: 1 }] }, h)).data.cart.id
        const pc = (await api.post("/store/payment-collections", { cart_id: cart }, h)).data.payment_collection.id
        const sums = (xs: number[]) => ({ n: xs.length, min: xs.length ? +Math.min(...xs).toFixed(1) : null, median: xs.length ? +q(xs, 50)!.toFixed(1) : null, max: xs.length ? +Math.max(...xs).toFixed(1) : null })
        for (const kind of ["unpublish", "suspend"] as const) {
          const stale: number[] = [], firstRefused: number[] = [], checkout: number[] = [], staleCount: number[] = []
          for (let rep = 0; rep < 8; rep++) {
            const readers = client({ path: gate, keys: [key], duration_ms: 1500, concurrency: 16, records: true })
            await sleep(600 + Math.random() * 40)
            const tc0 = now()
            if (kind === "unpublish") await unpublish(c, tenantId, "bench"); else await c.resolve(TENANT_MODULE).updateTenants({ id: tenantId, status: "suspended" })
            const tc = now()
            // First checkout request after the commit: how long until it is refused.
            const s = now()
            const r = await api.post(`/store/payment-collections/${pc}/payment-sessions`, { provider_id: "pp_offline_sedra" }, h)
            checkout.push(now() - s)
            if (r.status !== 403) throw new Error("checkout not refused after " + kind + ": " + r.status)
            const res = await readers
            const after = res.records.filter((x: any) => x.s >= tc)
            const refused = (x: any) => (kind === "unpublish" ? x.state === "unpublished" : x.status === 403)
            const old = after.filter((x: any) => !refused(x) && x.status === 200)
            staleCount.push(old.length)
            stale.push(old.length ? Math.max(...old.map((x: any) => x.s - tc)) : 0)
            const fr = after.filter(refused).map((x: any) => x.s - tc)
            firstRefused.push(fr.length ? Math.min(...fr) : NaN)
            if (kind === "unpublish") await republish(c, tenantId, "bench"); else await c.resolve(TENANT_MODULE).updateTenants({ id: tenantId, status: "active" })
            await sleep(100)
          }
          out({ nc: `${kind}, 16 readers hammering the gate of that business, 8 repetitions (local)`, stale_answers_started_after_commit: sums(staleCount), latest_start_of_a_stale_answer_after_commit_ms: sums(stale), earliest_refused_gate_answer_start_after_commit_ms: sums(firstRefused.filter((x) => !isNaN(x))), checkout_first_request_refused_ms: sums(checkout) })
        }
        // Injected slow computation: the gate's website read takes `ms` after reading the rows (a pre-commit result).
        const web: any = c.resolve(WEBSITE_MODULE)
        const orig = web.listWebsites.bind(web)
        for (const ms of [200, 1000, 1400, 1700]) {
          let armed = false
          web.listWebsites = async (...a: any[]) => { const r = await orig(...a); if (armed && a[1]?.select && a[0]?.tenant_id === tenantId) { armed = false; await sleep(ms) } ; return r }
          armed = true
          const t0 = now()
          const r0 = api.get(gate, h).then((r: any) => ({ end: now(), status: r.status, state: r.data?.state?.state, reason: r.data?.error?.details?.reason }))
          await sleep(40)
          await unpublish(c, tenantId, "bench")
          const tc = now()
          const r1 = await api.get(gate, h)
          const e1 = now()
          const x0 = await r0
          const x2s = now()
          const r2 = await api.get(gate, h)
          const checkoutR = await (async () => { const s = now(); const r = await api.post(`/store/payment-collections/${pc}/payment-sessions`, { provider_id: "pp_offline_sedra" }, h); return { status: r.status, ms: +(now() - s).toFixed(1), reason: r.data?.error?.details?.reason } })()
          out({ nc_injected: `computation takes ${ms} ms after its read; unpublish commits 40 ms into it`, first_reader_answer: { status: x0.status, state: x0.state, reason: x0.reason, ms: +(x0.end - t0).toFixed(0) }, request_started_after_commit: { status: r1.status, state: r1.data?.state?.state, reason: r1.data?.error?.details?.reason, answered_ms_after_commit: +(e1 - tc).toFixed(0) }, next_request_after_the_flight_settled: { status: r2.status, state: r2.data?.state?.state, started_after_flight_ms: +(x2s - t0).toFixed(0) }, checkout_after_commit_during_stale_window: checkoutR })
          await sleep(ms + 300)
          await republish(c, tenantId, "bench")
          web.listWebsites = orig
          await sleep(100)
        }
      })

      it("measures the gate and the tenant read", async () => {
        await scenario("gate, cheap form (what the Worker sends without HTML_CACHE)", "/store/sedra/storefront-state?stamp=0", { concurrent: false })
        await scenario("gate, cheap form", "/store/sedra/storefront-state?stamp=0", { concurrent: true })
        await scenario("gate with stamp (HTML_CACHE form)", "/store/sedra/storefront-state", { concurrent: false })
        await scenario("tenant read, no stamp (after this change; what the Worker sends)", "/store/sedra/tenant", { concurrent: false })
        await scenario("tenant read, no stamp", "/store/sedra/tenant", { concurrent: true })
        await scenario("tenant read with stamp=1 (what every read cost before this change)", "/store/sedra/tenant?stamp=1", { concurrent: false })
        await scenario("tenant read with stamp=1", "/store/sedra/tenant?stamp=1", { concurrent: true })
      })
    })
  },
})
