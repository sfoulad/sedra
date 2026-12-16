import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { getSite, publish } from "../../src/lib/foulad/website"
import { BUSINESS_MODULE } from "../../src/modules/business"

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
