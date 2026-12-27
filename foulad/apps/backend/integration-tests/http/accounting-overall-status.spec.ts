import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { invoke } from "../../src/lib/foulad/pipeline"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import * as outbox from "../../src/lib/foulad/erp/outbox"
import "../../src/lib/foulad/capabilities"

jest.mock("../../src/lib/foulad/erp/outbox", () => {
  const actual = jest.requireActual("../../src/lib/foulad/erp/outbox")
  // Lazy and by proxy: the outbox module sits in an import cycle, so its exports are not read until used.
  const erpSyncStatus = jest.fn((...args: any[]) => actual.erpSyncStatus(...args))
  return new Proxy(actual, { get: (target, key) => (key === "erpSyncStatus" ? erpSyncStatus : target[key]) })
})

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
      afterEach(() => { delete process.env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION; delete process.env.SEDRA_ERP_GATEWAY_URL; delete process.env.SEDRA_ERP_KEY_ID; delete process.env.SEDRA_ERP_SIGNING_SECRET; })
      const readyLedger = async (label: string) => {
        process.env.SEDRA_ERP_GATEWAY_URL = "https://erp-gateway.example.test"; process.env.SEDRA_ERP_KEY_ID = "core-test"; process.env.SEDRA_ERP_SIGNING_SECRET = "not-a-real-secret"
        const t = (await provisionTenant(c(), { handle: `ov-${label}-${Date.now()}`, name: `ov ${label}` })).tenant
        await c().resolve(TENANT_MODULE).updateTenants({ id: t.id, settings: { ...(t.settings ?? {}), test_business: true } })
        const biz = await ensureErpBusiness(c(), t.id, { booksStartAt: new Date(Date.now() - 864e5 * 30) })
        await setErpProvisioningState(c(), t.id, "ready")
        return { t, biz }
      }
      const row = async (t: any, biz: any, id: string, o: any) => (c().resolve(ERP_MODULE) as any).createErpOutboxEvents([{ event_id: id, tenant_id: t.id, erp_business_id: biz.erp_business_id, type: "payment.refunded", source_id: id, payload: { type: "payment.refunded", event_id: id }, depends_on: [], meta: {}, attempts: 0, next_attempt_at: new Date(), ...o }])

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
      it("a ready ledger with no rows reads in sync", async () => {
        const { t } = await readyLedger("clean")
        expect((await run(t, "accounting.sync_status")).data.overall.code).toBe("in_sync")
      })

      it("an unposted reconciliation_required refund is not in sync, and both capabilities agree", async () => {
        const { t, biz } = await readyLedger("recon")
        await row(t, biz, "ref_ov_recon:refunded", { status: "skipped", last_error_reason: "reconciliation_required" })
        const sync = await run(t, "accounting.sync_status"), setup = await run(t, "accounting.setup_status")
        expect(sync.data.overall).toMatchObject({ code: "needs_attention", needs_action: true })
        expect(sync.data.overall.message.en).not.toMatch(/every sale, payment and refund/)
        expect(setup.data.overall).toEqual(sync.data.overall)
      })

      it("a held refund credit fault row is not in sync", async () => {
        const { t, biz } = await readyLedger("fault")
        await row(t, biz, "ref_ov_fault:refunded", { status: "held", last_error_reason: "erp_refund_credit_fault" })
        const sync = await run(t, "accounting.sync_status")
        expect(sync.data.outbox.held_refund_credit_fault).toBe(1)
        expect(sync.data.overall.code).toBe("needs_attention")
      })

      it("a held row of any reason makes the overall status not in sync, in both capabilities", async () => {
        const { t, biz } = await readyLedger("anyheld")
        await row(t, biz, "pay_ov_anyheld:captured", { type: "payment.captured", status: "held", last_error_reason: "erp_not_deployed" })
        await row(t, biz, "pay_ov_synced:captured", { type: "payment.captured", status: "applied" })
        const sync = await run(t, "accounting.sync_status"), setup = await run(t, "accounting.setup_status")
        expect(sync.data.outbox.held).toBe(1)
        expect(sync.data.overall).toMatchObject({ code: "needs_attention", needs_action: true })
        expect(sync.data.overall.message.en).toMatch(/1 event\(s\) are held/)
        expect(sync.data.overall.attention_items).toEqual([expect.objectContaining({ reason: "held", count: 1 })])
        expect(setup.data.overall).toEqual(sync.data.overall)
      })

      it("a row skipped for a closed accounting period needs attention and is not counted as sending automatically", async () => {
        const { t, biz } = await readyLedger("closedp")
        await row(t, biz, "pay_ov_closed:captured", { type: "payment.captured", status: "skipped", last_error_reason: "closed_period" })
        const sync = await run(t, "accounting.sync_status")
        expect(sync.data.outbox.held_closed_period).toBe(1)
        expect(sync.data.overall).toMatchObject({ code: "needs_attention", needs_action: true })
        expect(sync.data.overall.code).not.toBe("syncing")
        expect(sync.data.overall.message.en).toMatch(/closed/)
        expect(sync.data.overall.message.en).not.toMatch(/waiting to reach/)
        expect(sync.data.overall.attention_items).toEqual([expect.objectContaining({ reason: "closed_period", count: 1 })])
      })

      it("a registration-held pending row is counted once as waiting", async () => {
        const { t, biz } = await readyLedger("held")
        await row(t, biz, "pay_ov_held:captured", { type: "payment.captured", status: "pending", meta: { registration_hold: { since: new Date().toISOString(), resolved_at: null } } })
        const o = (await run(t, "accounting.sync_status")).data.overall
        expect(o.code).toBe("syncing")
        expect(o.message.en).toContain("1 event(s)")
      })

      it("setup_status keeps the setup state and reports the overall statement as unknown when the sync read fails", async () => {
        const { t } = await readyLedger("degrade")
        ;(outbox.erpSyncStatus as jest.Mock).mockRejectedValueOnce(new Error("sync read failed"))
        const setup = await run(t, "accounting.setup_status")
        expect(setup.ok).toBe(true)
        expect(setup.data.state).toBe("ready")
        expect(setup.data.overall.code).toBe("unknown")
      })
    })
  },
})
