import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { ERP_MODULE } from "../../src/modules/erp"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { assignPlan } from "../../src/lib/foulad/plans"
import { setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { erpEligible, erpSyncStatus } from "../../src/lib/foulad/erp/outbox"
import { emitOrderInvoiced, emitPaymentCaptured, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { BACKFILL_PER_PASS, maxLedgers, PROVISION_STARTS_PER_HOUR, provisionPass, requestAutoProvisioning, resetProvisionCapacityBlock } from "../../src/lib/foulad/erp/provision"
import { erpSetupStatus } from "../../src/lib/foulad/erp/setup"
import { syncSetupNotice } from "../../src/lib/foulad/erp/notice"
import { sweepMissingFacts } from "../../src/lib/foulad/erp/sweep"
import { afterBusinessCreated } from "../../src/lib/foulad/erp/hooks"

jest.setTimeout(240 * 1000)

/**
 * Automatic accounting provisioning for real merchants: eligibility, the kill switch, the triggers, the throttled backfill,
 * the provisioner limits, the pre-ledger rule, the merchant setup status and its one-per-transition notice. Real Postgres,
 * fake ERP gateway (stubs); no live gateway is ever called.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("Accounting auto-provisioning", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_DISABLE_ERP_AUTO_PROVISION: "" } as NodeJS.ProcessEnv
      const PAUSED = { ...ON, SEDRA_DISABLE_ERP_AUTO_PROVISION: "1" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const c = () => getContainer() as any
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const tenants = () => c().resolve(TENANT_MODULE) as any
      const t: Record<string, any> = {}

      /** A live merchant in Bahrain: what self-service registration writes (demo_data false, onboarding country). */
      const merchant = async (handle: string, over: Record<string, any> = {}, tenantOver: Record<string, any> = {}) => {
        const r = await provisionTenant(c(), { handle, name: handle })
        await tenants().updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), demo_data: false, onboarding: { country: "bh", self_service: true }, ...over }, ...tenantOver })
        return r
      }
      const rowOf = async (tenantId: string) => (await erp().listErpBusinesses({ tenant_id: tenantId }, { take: 1 }))[0]
      const noGateway = { start: async () => ({ kind: "state", state: "requested", error: null, status: 202 }) as any }
      const setOverride = async (tenantId: string, value: boolean) => {
        const svc = c().resolve(BUSINESS_MODULE)
        const old = await svc.listEntitlementOverrides({ tenant_id: tenantId, key: "features.erp_accounting" }, { take: 5 })
        if (old.length) await svc.deleteEntitlementOverrides(old.map((o: any) => o.id))
        await svc.createEntitlementOverrides({ tenant_id: tenantId, key: "features.erp_accounting", value, reason: "test", expires_at: null, granted_by: "test" })
      }

      beforeEach(async () => {
        resetProvisionCapacityBlock()
        t.A = await merchant("auto-live-a")
        t.B = await merchant("auto-live-b")
      })

      /* ------------------------------------------------------------------ eligibility */

      it("a live Bahrain merchant in a plan with accounting is eligible; every other business is refused with its own reason", async () => {
        expect(await erpEligible(c(), t.A.tenant.id, ON)).toMatchObject({ ok: true })
        const demo = await provisionTenant(c(), { handle: "auto-demo", name: "Demo" })
        expect(await erpEligible(c(), demo.tenant.id, ON)).toEqual({ ok: false, reason: "not_live_business" })
        const look = await merchant("qa-auto-lookalike")
        expect(await erpEligible(c(), look.tenant.id, ON)).toEqual({ ok: false, reason: "not_live_business" })
        const kw = await merchant("auto-kuwait", { onboarding: { country: "kw" } }, { default_currency_code: "kwd" })
        expect(await erpEligible(c(), kw.tenant.id, ON)).toEqual({ ok: false, reason: "not_bahrain" })
        const usd = await merchant("auto-usd", {}, { default_currency_code: "usd" })
        expect(await erpEligible(c(), usd.tenant.id, ON)).toEqual({ ok: false, reason: "not_bahrain" })
        await setOverride(t.B.tenant.id, false)
        expect(await erpEligible(c(), t.B.tenant.id, ON)).toEqual({ ok: false, reason: "not_in_plan" })
        expect(await erpEligible(c(), t.A.tenant.id, { ...ON, SEDRA_DISABLE_ERP_SYNC: "1" })).toEqual({ ok: false, reason: "disabled" })
      })

      it("the kill switch stops NEW ledgers of real merchants only; an existing ledger keeps flowing", async () => {
        expect(await erpEligible(c(), t.A.tenant.id, PAUSED)).toEqual({ ok: false, reason: "auto_provision_disabled" })
        expect(await requestAutoProvisioning(c(), PAUSED)).toMatchObject({ requested: 0 })
        expect(await erp().listErpBusinesses({}, { take: 10 })).toHaveLength(0)
        await requestAutoProvisioning(c(), ON)
        expect(await rowOf(t.A.tenant.id)).toBeTruthy()
        // The ledger exists: the switch, a downgrade and a missing override never cut it off.
        expect(await erpEligible(c(), t.A.tenant.id, PAUSED)).toMatchObject({ ok: true })
        await setOverride(t.A.tenant.id, false)
        expect(await erpEligible(c(), t.A.tenant.id, ON)).toMatchObject({ ok: true })
      })

      /* ------------------------------------------------------------------ triggers */

      it("business creation, a plan that starts to include accounting and the first financial fact each request one ledger, idempotently", async () => {
        // Creation (onboarding path hook).
        await afterBusinessCreated(c(), t.A.tenant.id)
        await afterBusinessCreated(c(), t.A.tenant.id)
        expect(await erp().listErpBusinesses({ tenant_id: t.A.tenant.id }, { take: 5 })).toHaveLength(1)
        expect((await rowOf(t.A.tenant.id)).books_start_at).toBeTruthy()
        // Plan change: a plan without the feature requests nothing, one with it does (assignPlan is the one plan writer).
        const svc = c().resolve(BUSINESS_MODULE)
        await svc.createPlans({ code: "auto-none", name: "None", version: 1, status: "active", classification: "commercial", entitlements: { modules: {}, features: { erp_accounting: false }, limits: {} }, prices: null })
        await svc.createPlans({ code: "auto-pro", name: "Pro", version: 1, status: "active", classification: "commercial", entitlements: { modules: {}, features: { erp_accounting: true }, limits: {} }, prices: null })
        await assignPlan(c(), t.B.tenant.id, "auto-none")
        expect(await rowOf(t.B.tenant.id)).toBeUndefined()
        await assignPlan(c(), t.B.tenant.id, "auto-pro")
        expect(await rowOf(t.B.tenant.id)).toMatchObject({ state: "requested" })
        await assignPlan(c(), t.B.tenant.id, "auto-pro")
        expect(await erp().listErpBusinesses({ tenant_id: t.B.tenant.id }, { take: 5 })).toHaveLength(1)
      })

      it("a test business is not requested unless it opted in; a real merchant of another country is never touched", async () => {
        const test = await provisionTenant(c(), { handle: "auto-test-biz", name: "T" })
        await tenants().updateTenants({ id: test.tenant.id, settings: { ...(test.tenant.settings ?? {}), test_business: true } })
        const kw = await merchant("auto-kw2", { onboarding: { country: "kw" } }, { default_currency_code: "kwd" })
        await requestAutoProvisioning(c(), ON)
        expect(await rowOf(test.tenant.id)).toBeUndefined()
        expect(await rowOf(kw.tenant.id)).toBeUndefined()
        await tenants().updateTenants({ id: test.tenant.id, settings: { test_business: true, erp_profile: { auto_provision: true } } })
        await requestAutoProvisioning(c(), ON)
        expect(await rowOf(test.tenant.id)).toBeTruthy()
      })

      /* ------------------------------------------------------------------ backfill */

      it("the backfill requests a ledger for every eligible business without one, a few per pass, and never changes existing rows", async () => {
        const more: any[] = []
        for (let i = 0; i < 4; i++) more.push(await merchant(`auto-bf-${i}`))
        // One already has a ledger (ready): untouched.
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        const before = await rowOf(t.A.tenant.id)
        const first = await requestAutoProvisioning(c(), ON)
        expect(first.requested).toBe(BACKFILL_PER_PASS)
        expect(first.waiting).toBeGreaterThan(0)
        let total = first.requested
        for (let i = 0; i < 5; i++) total += (await requestAutoProvisioning(c(), ON)).requested
        // 5 live merchants without a ledger (B and 4 more) get one each; none is requested twice.
        expect(total).toBe(5)
        expect(await erp().listErpBusinesses({}, { take: 50 })).toHaveLength(6)
        expect(await rowOf(t.A.tenant.id)).toMatchObject({ id: before.id, state: "ready", requested_at: before.requested_at })
        expect((await requestAutoProvisioning(c(), ON)).requested).toBe(0)
        // The sweep runs the backfill too.
        const extra = await merchant("auto-bf-late")
        const sw = await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect(sw.requested).toBe(1)
        expect(await rowOf(extra.tenant.id)).toBeTruthy()
      })

      /* ------------------------------------------------------------------ provisioner limits */

      it("a business whose profile is incomplete waits and is told what is missing; completing it is picked up at once and the ledger is started", async () => {
        await requestAutoProvisioning(c(), ON)
        const started: any[] = []
        const deps = { start: async (_c: any, b: string, p: any) => { started.push({ b, p }); return { kind: "state", state: "requested", error: null, status: 202 } as any }, status: async () => ({ kind: "state", state: "requested", error: null, status: 202 }) as any }
        const pass1 = await provisionPass(c(), { env: ON, config: CFG, deps })
        expect(pass1.waiting_profile).toBeGreaterThan(0)
        expect(started).toHaveLength(0)
        const st = await erpSetupStatus(c(), t.A.tenant.id, ON)
        expect(st.state).toBe("waiting_for_details")
        expect(st.missing.map((m) => m.field)).toEqual(expect.arrayContaining(["cr_number", "business_address", "branch_location"]))
        expect(JSON.stringify(st)).not.toMatch(/sb[0-9a-f]{30}|erp_business|gateway|secret|erpb_/)
        // The merchant saves the registration number, the registered address and a branch address with its block.
        const profile = require("../../src/lib/foulad/business-profile")
        await profile.updateProfile(c(), t.A.tenant.id, { actor: { type: "user", id: "user_owner", platformAdmin: false, scopes: "*", memberships: { [t.A.tenant.id]: "owner" } } as any, channel: "app" }, { cr_number: "123456-1", registered_address: { en: "Building 5, Road 12, Block 304, Manama" } })
        const [loc] = await c().resolve(Modules.STOCK_LOCATION).listStockLocations({ metadata: { foulad_tenant_id: t.A.tenant.id } }, { take: 1 })
        await c().resolve(Modules.STOCK_LOCATION).updateStockLocations(loc.id, { metadata: { ...(loc.metadata ?? {}), sedra_address: { v: 1, country_code: "bh", area: null, region: "CAPITAL", block: "304", road: "12", building: "5", address_text: "Building 5, Road 12, Block 304" } } })
        const after = await erpSetupStatus(c(), t.A.tenant.id, ON)
        expect(after.missing).toEqual([])
        expect(after.state).toBe("setting_up")
        // The nudge cleared the 15 minute wait: the very next pass starts it, with the city derived from the block (not invented).
        const row = await rowOf(t.A.tenant.id)
        await require("../../src/lib/foulad/erp/setup").onMerchantDetailsChanged(c(), t.A.tenant.id, "profile_updated", ON)
        expect((await rowOf(t.A.tenant.id)).provision_next_at).toBeNull()
        expect(row).toBeTruthy()
        await provisionPass(c(), { env: ON, config: CFG, deps })
        expect(started).toHaveLength(1)
        expect(started[0].p).toMatchObject({ cr_number: "123456-1", address: { city: "Capital Governorate", line1: "Building 5, Road 12, Block 304, Manama" }, country: "Bahrain", currency: "BHD" })
        expect(await rowOf(t.A.tenant.id)).toMatchObject({ state: "provisioning" })
        expect((await rowOf(t.A.tenant.id)).provision_started_at).toBeTruthy()
      })

      it("starts at most one ledger per pass and stays under the hourly budget", async () => {
        for (const x of [t.A, t.B]) await erp().createErpBusinesses({ tenant_id: x.tenant.id, erp_business_id: `sb${x.tenant.id.replace(/[^a-z0-9]/gi, "").toLowerCase().padEnd(30, "0").slice(0, 30)}`, state: "requested", requested_at: new Date(), state_changed_at: new Date(), books_start_at: new Date() })
        const cfgOf = (x: any) => ({ cr_number: "123456-1", address_line1: "Road 1", city: "Manama", auto_provision: true, _t: x })
        for (const x of [t.A, t.B]) await tenants().updateTenants({ id: x.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: cfgOf(x) } })
        const started: string[] = []
        const deps = { start: async (_c: any, b: string) => { started.push(b); return { kind: "state", state: "requested", error: null, status: 202 } as any }, status: async () => ({ kind: "state", state: "requested", error: null, status: 202 }) as any }
        const r = await provisionPass(c(), { env: ON, config: CFG, deps })
        expect(started).toHaveLength(1)
        expect(r.deferred).toBe(1)
        // Hourly budget: businesses started within the last hour are counted.
        expect(PROVISION_STARTS_PER_HOUR).toBeLessThanOrEqual(30)
      })

      it("Core never starts more ledgers than SEDRA_ERP_MAX_LEDGERS; a ledger already started is still resumed", async () => {
        const idOf = (x: any) => `sb${x.tenant.id.replace(/[^a-z0-9]/gi, "").toLowerCase().padEnd(30, "0").slice(0, 30)}`
        await erp().createErpBusinesses({ tenant_id: t.A.tenant.id, erp_business_id: idOf(t.A), state: "requested", requested_at: new Date(Date.now() - 7_200_000), state_changed_at: new Date(), books_start_at: new Date(), provision_started_at: new Date(Date.now() - 7_200_000) })
        await erp().createErpBusinesses({ tenant_id: t.B.tenant.id, erp_business_id: idOf(t.B), state: "requested", requested_at: new Date(), state_changed_at: new Date(), books_start_at: new Date() })
        for (const x of [t.A, t.B]) await tenants().updateTenants({ id: x.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama", auto_provision: true } } })
        const started: string[] = []
        const deps = { start: async (_c: any, b: string) => { started.push(b); return { kind: "state", state: "requested", error: null, status: 202 } as any } }
        const r = await provisionPass(c(), { env: { ...ON, SEDRA_ERP_MAX_LEDGERS: "1" }, config: CFG, deps, startsPerPass: 5 })
        expect(started).toEqual([idOf(t.A)])
        expect(r.deferred).toBe(1)
        expect(r.ledger_cap_reached).toBe(1)
        const [b] = await erp().listErpBusinesses({ tenant_id: t.B.tenant.id })
        expect(b.state).toBe("requested")
        expect(b.provision_started_at).toBeNull()
        expect(maxLedgers({})).toBe(25)
        expect(maxLedgers({ SEDRA_ERP_MAX_LEDGERS: "0" })).toBe(25)
        expect(maxLedgers({ SEDRA_ERP_MAX_LEDGERS: "40" })).toBe(40)
      })

      it("when the provisioner is full nothing more is started, the business is not failed, and the platform sees why", async () => {
        for (const x of [t.A, t.B]) {
          await erp().createErpBusinesses({ tenant_id: x.tenant.id, erp_business_id: `sb${x.tenant.id.replace(/[^a-z0-9]/gi, "").toLowerCase().padEnd(30, "0").slice(0, 30)}`, state: "requested", requested_at: new Date(), state_changed_at: new Date(), books_start_at: new Date() })
          await tenants().updateTenants({ id: x.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama" } } })
        }
        const calls: string[] = []
        const full = { start: async (_c: any, b: string) => { calls.push(b); return { kind: "capacity", reason: "business_limit_reached", status: 409 } as any } }
        const r1 = await provisionPass(c(), { env: ON, config: CFG, deps: full, startsPerPass: 5 })
        expect(r1).toMatchObject({ capacity: 1, capacity_blocked: "business_limit_reached" })
        const r2 = await provisionPass(c(), { env: ON, config: CFG, deps: full, startsPerPass: 5 })
        expect(calls).toHaveLength(1)
        expect(r2.capacity_blocked).toBe("business_limit_reached")
        const rows = await erp().listErpBusinesses({}, { take: 10 })
        expect(rows.every((x: any) => x.state === "requested" && x.provision_attempts === 0)).toBe(true)
        expect(rows.some((x: any) => x.last_error_reason === "provision:business_limit_reached")).toBe(true)
        // The merchant just sees "setting up".
        expect((await erpSetupStatus(c(), t.A.tenant.id, ON)).state).toBe("setting_up")
      })

      /* ------------------------------------------------------------------ pre-ledger rule */

      const orderOf = async (x: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: x.region_id, sales_channel_id: x.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 5 }] } as any })
        return result as any
      }
      const capture = async (orderId: string, id: string, amount = 5) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, 'pp_system_default', '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, raw, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', 'pp_system_default', '{}', ?, ?, now(), now(), now())`, [id, amount, raw, pc.id, `payses_${id}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_${id}`, amount, raw, id])
      }

      it("money events of orders placed before the books started are skipped (pre_ledger), audited and counted; later orders flow", async () => {
        const old = await orderOf(t.A)
        await capture(old.id, "pay_old1")
        await pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values ('refund_old1', 2, '{"value":"2","precision":20}'::jsonb, 'pay_old1', 'user_x', 'succeeded', now(), now())`)
        // The ledger is requested now: the books start now.
        await requestAutoProvisioning(c(), ON)
        const biz = await rowOf(t.A.tenant.id)
        expect(new Date(biz.books_start_at).getTime()).toBeGreaterThan(new Date(old.created_at).getTime())
        // The sweep never invoices history; the money events become explicit skipped rows instead of waiting forever.
        const sw = await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect(sw.invoices).toBe(0)
        // (the sweep may already have recorded the money events as skipped; either way each is created once)
        expect(["created", "exists"]).toContain(((await emitPaymentCaptured(c(), "pay_old1", null, ON)) as any)[0].status)
        expect(["created", "exists"]).toContain(((await emitPaymentRefunded(c(), "pay_old1", null, ON)) as any)[0].status)
        expect(["created", "exists"]).toContain(((await emitOrderInvoiced(c(), old.id, null, ON)) as any).status)
        const rows = await erp().listErpOutboxEvents({ tenant_id: t.A.tenant.id }, { take: 50 })
        expect(rows.map((r: any) => r.status)).toEqual(expect.arrayContaining(["skipped"]))
        expect(rows.every((r: any) => r.status === "skipped" && r.last_error_reason === "pre_ledger" && (r.depends_on ?? []).length === 0)).toBe(true)
        expect(rows.map((r: any) => r.type).sort()).toEqual(["order.invoiced", "payment.captured", "payment.refunded"])
        // Not a failure: nothing in dead letters, nothing blocked; counted in the sync status and audited as a success.
        const status = await erpSyncStatus(c(), t.A.tenant.id, ON)
        expect(status.outbox).toMatchObject({ skipped_pre_ledger: 3, dead_letter: 0, blocked_by_dead_letter: 0, pending: 0 })
        const audit = await c().resolve("agentGovernanceModuleService" in c() ? "agentGovernanceModuleService" : require("../../src/modules/agent-governance").AGENT_GOVERNANCE_MODULE).listAuditLogs({ tenant_id: t.A.tenant.id, capability: "accounting.erp_delivery" }, { take: 20 })
        expect(audit.filter((a: any) => a.status === "success").length).toBe(3)
        expect(audit.some((a: any) => a.status === "failed")).toBe(false)
        // Idempotent: asking again adds nothing.
        await emitPaymentCaptured(c(), "pay_old1", null, ON)
        await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect(await erp().listErpOutboxEvents({ tenant_id: t.A.tenant.id }, { take: 50 })).toHaveLength(3)
        // An order placed after the books started is invoiced and its payment waits for that invoice, as always.
        const fresh = await orderOf(t.A)
        const inv = (await emitOrderInvoiced(c(), fresh.id, null, ON)) as any
        expect(inv.row.status).toBe("pending")
        await capture(fresh.id, "pay_new1")
        const pay = (await emitPaymentCaptured(c(), "pay_new1", null, ON))[0] as any
        expect(pay.row).toMatchObject({ status: "pending", depends_on: [`ord_${fresh.id}:invoiced`] })
        expect((await erpSetupStatus(c(), t.A.tenant.id, ON)).skipped_pre_ledger).toBe(3)
      })

      it("a ledger of a business that has none yet is created by its first invoice with that order inside the books", async () => {
        const o = await orderOf(t.B)
        const r = (await emitOrderInvoiced(c(), o.id, null, ON)) as any
        expect(r.row.status).toBe("pending")
        expect(new Date((await rowOf(t.B.tenant.id)).books_start_at).getTime()).toBeLessThanOrEqual(new Date(o.created_at).getTime() + 1)
      })

      /* ------------------------------------------------------------------ setup status and notice */

      it("setup status: not eligible with a reason, waiting with details, setting up, ready with the books start, failed with a retry", async () => {
        const kw = await merchant("auto-kw3", { onboarding: { country: "kw" } }, { default_currency_code: "kwd" })
        expect(await erpSetupStatus(c(), kw.tenant.id, ON)).toMatchObject({ state: "not_eligible", eligible: false, reason: "not_bahrain" })
        await setOverride(t.B.tenant.id, false)
        const np = await erpSetupStatus(c(), t.B.tenant.id, ON)
        expect(np).toMatchObject({ state: "not_eligible", reason: "not_in_plan" })
        expect(np.title.ar).toBeTruthy()
        expect(await erpSetupStatus(c(), t.A.tenant.id, PAUSED)).toMatchObject({ state: "not_eligible", reason: "paused" })
        await requestAutoProvisioning(c(), ON)
        await tenants().updateTenants({ id: t.A.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama" } } })
        expect(await erpSetupStatus(c(), t.A.tenant.id, ON)).toMatchObject({ state: "setting_up", ready: false, progress: 5 })
        await setErpProvisioningState(c(), t.A.tenant.id, "provisioning")
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        const ready = await erpSetupStatus(c(), t.A.tenant.id, ON)
        expect(ready).toMatchObject({ state: "ready", ready: true, missing: [] })
        expect(ready.books_start_at).toBeTruthy()
        expect(ready.ready_at).toBeTruthy()
        expect(ready.books_note?.en).toMatch(/not imported/)
        await setErpProvisioningState(c(), t.A.tenant.id, "suspended")
        expect((await erpSetupStatus(c(), t.A.tenant.id, ON)).state).toBe("suspended")
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        await erp().updateErpBusinesses({ id: (await rowOf(t.A.tenant.id)).id, state: "failed" })
        expect(await erpSetupStatus(c(), t.A.tenant.id, ON)).toMatchObject({ state: "failed", retry: { capability: "accounting.retry_failed", needs_approval: true } })
      })

      it("tells owners and managers once per transition (waiting_for_details, failed), clears it when the state moves on and never notifies otherwise", async () => {
        const members = tenants()
        await members.createTenantMembers({ tenant_id: t.A.tenant.id, actor_type: "user", actor_id: "user_owner_a", role: "owner" })
        await members.createTenantMembers({ tenant_id: t.A.tenant.id, actor_type: "user", actor_id: "user_manager_a", role: "manager" })
        await members.createTenantMembers({ tenant_id: t.A.tenant.id, actor_type: "user", actor_id: "user_operator_a", role: "operator" })
        await requestAutoProvisioning(c(), ON)
        const inbox = async (extra: any = {}) => c().resolve(APP_ACCESS_MODULE).listAppNotifications({ tenant_id: t.A.tenant.id, type: "accounting_setup", ...extra }, { take: 50 })
        // waiting_for_details: one item for each owner and manager, not for the operator.
        expect(await syncSetupNotice(c(), t.A.tenant.id, ON)).toBe("notified")
        let items = await inbox()
        expect(items.map((i: any) => i.user_id).sort()).toEqual(["user_manager_a", "user_owner_a"])
        expect(items[0]).toMatchObject({ requires_action: true, severity: "warning", specialist: "finance" })
        expect(items[0].data).toMatchObject({ type: "accounting_setup", state: "waiting_for_details", tenant_id: t.A.tenant.id })
        expect(items[0].data.missing).toEqual(expect.arrayContaining(["cr_number"]))
        expect(JSON.stringify(items[0].data)).not.toMatch(/sb[0-9a-f]{30}/)
        // Repeated passes write nothing more.
        for (let i = 0; i < 3; i++) expect(await syncSetupNotice(c(), t.A.tenant.id, ON)).toBe("unchanged")
        expect(await inbox()).toHaveLength(2)
        // Details complete -> setting_up: the items are resolved, nothing new is written.
        await tenants().updateTenants({ id: t.A.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama" } } })
        expect(await syncSetupNotice(c(), t.A.tenant.id, ON)).toBe("cleared")
        items = await inbox()
        expect(items).toHaveLength(2)
        expect(items.every((i: any) => i.requires_action === false && i.action_resolved_at)).toBe(true)
        expect(await syncSetupNotice(c(), t.A.tenant.id, ON)).toBe("unchanged")
        // ready: nothing.
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        expect(await syncSetupNotice(c(), t.A.tenant.id, ON)).toBe("unchanged")
        expect(await inbox()).toHaveLength(2)
        // failed: a new transition, one new critical item per recipient; a retry clears it.
        await erp().updateErpBusinesses({ id: (await rowOf(t.A.tenant.id)).id, state: "failed" })
        expect(await syncSetupNotice(c(), t.A.tenant.id, ON)).toBe("notified")
        items = await inbox({ requires_action: true })
        expect(items).toHaveLength(2)
        expect(items[0]).toMatchObject({ severity: "critical" })
        expect(items[0].data.state).toBe("failed")
        expect(await syncSetupNotice(c(), t.A.tenant.id, ON)).toBe("unchanged")
        await erp().updateErpBusinesses({ id: (await rowOf(t.A.tenant.id)).id, state: "requested", provision_next_at: null })
        expect(await syncSetupNotice(c(), t.A.tenant.id, ON)).toBe("cleared")
        expect(await inbox({ requires_action: true })).toHaveLength(0)
        expect(await inbox()).toHaveLength(4)
        // Another business never gets or sees these.
        expect(await c().resolve(APP_ACCESS_MODULE).listAppNotifications({ tenant_id: t.B.tenant.id, type: "accounting_setup" }, { take: 5 })).toHaveLength(0)
      })
    })
  },
})
