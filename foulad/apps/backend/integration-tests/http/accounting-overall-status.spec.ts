import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

/** accounting.setup_status and accounting.sync_status carry the same `overall` statement; with the activation flags OFF it says so and nothing is syncing. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("accounting overall status", () => {
      const c = () => getContainer() as any
      let n = 0
      const owner = (tenant: string) => ({ type: "user" as const, id: `user_ov_${tenant}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: "owner" as const } })
      const run = (t: any, capability: string) => invoke(c(), owner(t.id), { capability, tenant: t.handle, input: {}, idempotency_key: `ov-${++n}-${Date.now()}` }, { channel: "test" } as any) as Promise<any>
      afterEach(() => { delete process.env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION })

      it("a live merchant with activation OFF reads not_activated in both, nothing syncing, no ledger", async () => {
        delete process.env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION
        const live = (await provisionTenant(c(), { handle: `ov-live-${Date.now()}`, name: "ov live" })).tenant
        await c().resolve(TENANT_MODULE).updateTenants({ id: live.id, settings: { ...(live.settings ?? {}), demo_data: false } })
        const setup = await run(live, "accounting.setup_status")
        const sync = await run(live, "accounting.sync_status")
        expect(setup.ok && sync.ok).toBe(true)
        expect(setup.data).toMatchObject({ state: "not_eligible", reason: "paused" })
        expect(sync.data.provisioning.state).toBe("none")
        expect(setup.data.overall).toMatchObject({ code: "not_activated", needs_action: false, syncing_to_ledger: false })
        expect(setup.data.overall.message.ar).toBeTruthy()
        expect(sync.data.overall).toEqual(setup.data.overall)
      })

      it("a test business with no ledger is never reported as in sync, and both agree", async () => {
        const biz = (await provisionTenant(c(), { handle: `ov-test-${Date.now()}`, name: "ov test" })).tenant
        await c().resolve(TENANT_MODULE).updateTenants({ id: biz.id, settings: { ...(biz.settings ?? {}), test_business: true } })
        const setup = await run(biz, "accounting.setup_status")
        const sync = await run(biz, "accounting.sync_status")
        expect(sync.data.overall).toEqual(setup.data.overall)
        expect(["in_sync", "syncing"]).not.toContain(setup.data.overall.code)
      })
    })
  },
})
