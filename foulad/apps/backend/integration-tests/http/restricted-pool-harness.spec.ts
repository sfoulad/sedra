import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { Client } from "pg"

jest.setTimeout(120 * 1000)

/**
 * Proof that the test-only pool cap (SEDRA_IT_DB_POOL_MAX, integration-tests/setup.js) is real: the knex pool's own limit and the number of
 * server connections of the test database seen from a separate connection while many queries run at once. Without the variable the harness
 * is unchanged (no cap is applied). Synthetic queries only.
 */
const CAP = process.env.SEDRA_IT_DB_POOL_MAX ? Number(process.env.SEDRA_IT_DB_POOL_MAX) : null

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("restricted database pool for integration runs", () => {
      const pg = () => (getContainer() as any).resolve(ContainerRegistrationKeys.PG_CONNECTION) as any

      it("the pool limit follows the variable, or stays the default without it", () => {
        const pool = pg().client.pool
        if (CAP === null) {
          expect(pool.max).toBeGreaterThan(4)
          expect(process.env.DB_POOL_MAX).toBeUndefined()
        } else {
          expect(pool.max).toBe(CAP)
          expect(pool.min).toBeLessThanOrEqual(CAP)
          expect(process.env.DB_POOL_MAX).toBe(String(CAP))
        }
      })

      it("under load the application holds no more server connections than the limit", async () => {
        const name = (await pg().raw("select current_database() as db")).rows[0].db
        const probe = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: "postgres" })
        await probe.connect()
        let peak = 0
        let done = false
        const sampler = (async () => {
          while (!done) {
            peak = Math.max(peak, (await probe.query("select count(*)::int as n from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()", [name])).rows[0].n)
            await new Promise((r) => setTimeout(r, 5))
          }
        })()
        try {
          await Promise.all(Array.from({ length: 40 }, () => pg().raw("select pg_sleep(0.05)")))
        } finally {
          done = true
          await sampler
          await probe.end()
        }
        expect(peak).toBeGreaterThan(0)
        if (CAP !== null) {
          expect(peak).toBeLessThanOrEqual(CAP)
          expect(peak).toBe(CAP) // the load really used the whole pool, so the cap, not idleness, is what held it
        } else {
          expect(peak).toBeGreaterThan(4)
        }
      })
    })
  },
})
