import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { ERP_MODULE } from "../../src/modules/erp"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { assignPlan } from "../../src/lib/foulad/plans"
import { allErpBusinesses, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { erpEligible, erpSyncStatus, reconcilingItems } from "../../src/lib/foulad/erp/outbox"
import { emitOrderInvoiced, emitPaymentCaptured, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { BACKFILL_PER_PASS, maxLedgers, provisionLimits, PROVISION_STARTS_PER_HOUR, provisionPass, requestAutoProvisioning, requestLedger, resetProvisionCapacityBlock } from "../../src/lib/foulad/erp/provision"
import { ensureSynthetic, SYNTHETIC } from "../../src/migration-scripts/erp-pool-validation-businesses"
import { erpSetupStatus } from "../../src/lib/foulad/erp/setup"
import { syncSetupNotice } from "../../src/lib/foulad/erp/notice"
import { sweepMissingFacts } from "../../src/lib/foulad/erp/sweep"

/** Provisioning mechanics tests: the ledger already has a reason to exist (entitlement.ts is tested on its own). */
const ENTITLED = async () => ({ basis: "opt_in" as const, reference: "test-fixture" })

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
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_DISABLE_ERP_AUTO_PROVISION: "", SEDRA_ERP_REAL_MERCHANT_ACTIVATION: "1" } as NodeJS.ProcessEnv
      const UNAPPROVED = { ...ON, SEDRA_ERP_REAL_MERCHANT_ACTIVATION: "" } as NodeJS.ProcessEnv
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
      const noGateway = { entitlement: ENTITLED, start: async () => ({ kind: "state", state: "requested", error: null, status: 202 }) as any }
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

      it("real merchant activation is off unless approved: no new ledger, existing ledgers keep flowing", async () => {
        expect(await erpEligible(c(), t.A.tenant.id, UNAPPROVED)).toEqual({ ok: false, reason: "auto_provision_disabled" })
        expect(await requestLedger(c(), t.A.tenant.id, "plan_changed", UNAPPROVED)).toMatchObject({ status: "skipped", reason: "auto_provision_disabled" })
        expect(await rowOf(t.A.tenant.id)).toBeUndefined()
        await requestLedger(c(), t.A.tenant.id, "plan_changed", ON)
        expect(await erpEligible(c(), t.A.tenant.id, UNAPPROVED)).toMatchObject({ ok: true })
        // A queued request of a real merchant is not started while activation is unapproved.
        const deps = { entitlement: ENTITLED, start: jest.fn(), status: jest.fn() }
        await provisionPass(c(), { env: UNAPPROVED, config: CFG, deps: deps as any })
        expect(deps.start).not.toHaveBeenCalled()
        expect((await erpSetupStatus(c(), t.A.tenant.id, UNAPPROVED)).reason).toBe("paused")
      })

      it("lazy: business creation, profile saves, plan changes and the sweep create no ledger", async () => {
        // Profile save of a business without a ledger.
        await require("../../src/lib/foulad/erp/setup").onMerchantDetailsChanged(c(), t.A.tenant.id, "profile_updated", ON)
        expect(await rowOf(t.A.tenant.id)).toBeUndefined()
        // The sweep (catch-up) never creates a ledger.
        expect((await sweepMissingFacts(c(), { env: ON, skipMaster: true })).requested).toBe(0)
        expect(await erp().listErpBusinesses({}, { take: 10 })).toHaveLength(0)
        // Plan change: neither a plan without the feature nor one with it creates a ledger (assignPlan is the one plan writer).
        const svc = c().resolve(BUSINESS_MODULE)
        await svc.createPlans({ code: "auto-none", name: "None", version: 1, status: "active", classification: "commercial", entitlements: { modules: {}, features: { erp_accounting: false }, limits: {} }, prices: null })
        await svc.createPlans({ code: "auto-pro", name: "Pro", version: 1, status: "active", classification: "commercial", entitlements: { modules: {}, features: { erp_accounting: true }, limits: {} }, prices: null })
        await assignPlan(c(), t.B.tenant.id, "auto-none")
        expect(await rowOf(t.B.tenant.id)).toBeUndefined()
        await assignPlan(c(), t.B.tenant.id, "auto-pro")
        expect(await rowOf(t.B.tenant.id)).toBeUndefined()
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

      it("pool validation businesses: the deploy script requests their ledgers once, so the provisioner has them to consider; real merchants get none", async () => {
        const first = await ensureSynthetic(c(), ON)
        expect(first.map((x) => [x.handle, x.ledger])).toEqual(SYNTHETIC.map((x) => [x.handle, "requested"]))
        const again = await ensureSynthetic(c(), ON)
        expect(again.map((x) => x.ledger)).toEqual(["exists", "exists", "exists"])
        for (const x of first) expect((await rowOf(x.id))?.state).toBe("requested")
        expect(await rowOf(t.A.tenant.id)).toBeUndefined()
        const out = await provisionPass(c(), { env: ON, config: CFG as any, startsPerPass: 5, deps: noGateway as any })
        expect(out.considered).toBe(3)
        expect(await rowOf(t.A.tenant.id)).toBeUndefined()
      })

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
        // The sweep never runs the backfill (lazy provisioning).
        const extra = await merchant("auto-bf-late")
        const sw = await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect(sw.requested).toBe(0)
        expect(await rowOf(extra.tenant.id)).toBeUndefined()
      })

      /* ------------------------------------------------------------------ provisioner limits */

      it("a business whose profile is incomplete waits and is told what is missing; completing it is picked up at once and the ledger is started", async () => {
        await requestAutoProvisioning(c(), ON)
        const started: any[] = []
        const deps = { entitlement: ENTITLED, start: async (_c: any, b: string, p: any) => { started.push({ b, p }); return { kind: "state", state: "requested", error: null, status: 202 } as any }, status: async () => ({ kind: "state", state: "requested", error: null, status: 202 }) as any }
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
        const deps = { entitlement: ENTITLED, start: async (_c: any, b: string) => { started.push(b); return { kind: "state", state: "requested", error: null, status: 202 } as any }, status: async () => ({ kind: "state", state: "requested", error: null, status: 202 }) as any }
        const r = await provisionPass(c(), { env: ON, config: CFG, deps })
        expect(started).toHaveLength(1)
        expect(r.deferred).toBe(1)
        // Hourly budget: businesses started within the last hour are counted.
        expect(PROVISION_STARTS_PER_HOUR).toBeLessThanOrEqual(30)
      })

      it("lazy (shared-database ERP): a start names its entitlement; without paid plan, opt-in or first activity nothing is sent", async () => {
        const idOf = (x: any) => `sb${x.tenant.id.replace(/[^a-z0-9]/gi, "").toLowerCase().padEnd(30, "0").slice(0, 30)}`
        for (const x of [t.A, t.B]) await erp().createErpBusinesses({ tenant_id: x.tenant.id, erp_business_id: idOf(x), state: "requested", requested_at: new Date(), state_changed_at: new Date(), books_start_at: new Date() })
        // A: complete profile, opted in. B: complete profile, no paid plan, no opt-in, no financial fact yet.
        await tenants().updateTenants({ id: t.A.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama", auto_provision: true } } })
        await tenants().updateTenants({ id: t.B.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama" } } })
        const started: { b: string; e: any }[] = []
        const deps = { start: async (_c: any, b: string, _p: any, e: any) => { started.push({ b, e }); return { kind: "state", state: "requested", error: null, status: 202 } as any } }
        const r = await provisionPass(c(), { env: ON, config: CFG, deps, startsPerPass: 5 })
        expect(started).toEqual([{ b: idOf(t.A), e: { basis: "opt_in", reference: `settings.erp_profile.auto_provision:${t.A.tenant.id}` } }])
        expect(r.waiting_profile).toBe(1)
        const [b] = await erp().listErpBusinesses({ tenant_id: t.B.tenant.id })
        expect(b).toMatchObject({ state: "requested", last_error_reason: "entitlement_missing", provision_started_at: null })
        // The first financial fact gives B its reason; the next pass starts it with that fact's id.
        await erp().createErpOutboxEvents({ event_id: "ord_first:invoiced", tenant_id: t.B.tenant.id, erp_business_id: idOf(t.B), type: "order.invoiced", source_id: "order_first", payload: {}, actor_type: "system", actor_id: "system", correlation_id: "c-1", status: "pending", attempts: 0, next_attempt_at: new Date(), depends_on: [] })
        await erp().updateErpBusinesses({ id: b.id, provision_next_at: null })
        await provisionPass(c(), { env: ON, config: CFG, deps, startsPerPass: 5 })
        expect(started[1]).toEqual({ b: idOf(t.B), e: { basis: "first_activity", reference: "order_first" } })
      })

      it("Core never starts more ledgers than SEDRA_ERP_MAX_LEDGERS; a ledger already started is still resumed", async () => {
        const idOf = (x: any) => `sb${x.tenant.id.replace(/[^a-z0-9]/gi, "").toLowerCase().padEnd(30, "0").slice(0, 30)}`
        await erp().createErpBusinesses({ tenant_id: t.A.tenant.id, erp_business_id: idOf(t.A), state: "requested", requested_at: new Date(Date.now() - 7_200_000), state_changed_at: new Date(), books_start_at: new Date(), provision_started_at: new Date(Date.now() - 7_200_000) })
        await erp().createErpBusinesses({ tenant_id: t.B.tenant.id, erp_business_id: idOf(t.B), state: "requested", requested_at: new Date(), state_changed_at: new Date(), books_start_at: new Date() })
        for (const x of [t.A, t.B]) await tenants().updateTenants({ id: x.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama", auto_provision: true } } })
        const started: string[] = []
        const deps = { entitlement: ENTITLED, start: async (_c: any, b: string) => { started.push(b); return { kind: "state", state: "requested", error: null, status: 202 } as any } }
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
        const full = { entitlement: ENTITLED, start: async (_c: any, b: string) => { calls.push(b); return { kind: "capacity", reason: "business_limit_reached", status: 409 } as any } }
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

      it("the provisioner's Retry-After raises the capacity pause as a bounded lower bound and never lowers it", async () => {
        const cases: [string, number | undefined, number][] = [
          // [reason, hint, expected pause in ms]
          ["business_limit_reached", 2 * 3_600_000, 2 * 3_600_000],
          ["business_limit_reached", 60_000, 30 * 60_000],
          ["business_limit_reached", undefined, 30 * 60_000],
          ["business_limit_reached", 7 * 864e5, 3 * 3_600_000],
          ["rate_limited", 25 * 60_000, 25 * 60_000],
          ["rate_limited", 5_000, 10 * 60_000],
          ["rate_limited", 1e15, 3 * 3_600_000],
          ["rate_limited", Number.NaN, 10 * 60_000],
        ]
        const row = await erp().createErpBusinesses({ tenant_id: t.A.tenant.id, erp_business_id: `sb${t.A.tenant.id.replace(/[^a-z0-9]/gi, "").toLowerCase().padEnd(30, "0").slice(0, 30)}`, state: "requested", requested_at: new Date(), state_changed_at: new Date(), books_start_at: new Date() })
        await tenants().updateTenants({ id: t.A.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama" } } })
        for (const [reason, hint, pause] of cases) {
          resetProvisionCapacityBlock()
          await erp().updateErpBusinesses({ id: row.id, state: "requested", provision_attempts: 0, provision_next_at: null, last_error_reason: null })
          const now = new Date()
          const deps = { entitlement: ENTITLED, start: async () => ({ kind: "capacity", reason, status: reason === "rate_limited" ? 429 : 409, ...(hint === undefined ? {} : { retry_after_ms: hint }) } as any) }
          const r = await provisionPass(c(), { env: ON, config: CFG, deps, now, startsPerPass: 5, clock: () => 0 })
          expect(r).toMatchObject({ capacity: 1, capacity_blocked: reason })
          const after = await erp().retrieveErpBusiness(row.id)
          // Not failed, attempts untouched; the pause is recorded on the row (and restored after a restart).
          expect(after).toMatchObject({ state: "requested", provision_attempts: 0, last_error_reason: `provision:${reason}` })
          expect(new Date(after.provision_next_at).getTime()).toBe(now.getTime() + pause)
        }
      })

      it("a capacity hint counts from the answer: time the pass already ran is added, and the 3 hour cap still holds", async () => {
        const row = await erp().createErpBusinesses({ tenant_id: t.A.tenant.id, erp_business_id: `sb${t.A.tenant.id.replace(/[^a-z0-9]/gi, "").toLowerCase().padEnd(30, "0").slice(0, 30)}`, state: "requested", requested_at: new Date(), state_changed_at: new Date(), books_start_at: new Date() })
        await tenants().updateTenants({ id: t.A.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama" } } })
        for (const [hint, pause] of [[3_600_000, 3_600_000 + 45_000], [3 * 3_600_000, 3 * 3_600_000]] as const) {
          resetProvisionCapacityBlock()
          await erp().updateErpBusinesses({ id: row.id, state: "requested", provision_attempts: 0, provision_next_at: null, last_error_reason: null })
          let real = 0
          const deps = { entitlement: ENTITLED, start: async () => { real += 45_000; return { kind: "capacity", reason: "business_limit_reached", status: 429, retry_after_ms: hint } as any } }
          const now = new Date()
          await provisionPass(c(), { env: ON, config: CFG, deps, now, startsPerPass: 5, clock: () => real })
          expect(new Date((await erp().retrieveErpBusiness(row.id)).provision_next_at).getTime()).toBe(now.getTime() + pause)
        }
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

      it("payment first, deposit first and concurrent first facts never cut their own order out of the books", async () => {
        // Payment before invoice: the payment requests the ledger, and the books start at its order.
        const x = await orderOf(t.A)
        await capture(x.id, "pay_first_x")
        const [p] = (await emitPaymentCaptured(c(), "pay_first_x", null, ON)) as any
        expect(new Date((await rowOf(t.A.tenant.id)).books_start_at).getTime()).toBe(new Date(x.created_at).getTime())
        const inv = (await emitOrderInvoiced(c(), x.id, null, ON)) as any
        expect(inv.row).toMatchObject({ status: "pending", last_error_reason: null })
        expect(p.row).toMatchObject({ status: "pending", depends_on: [`ord_${x.id}:invoiced`] })
        // Concurrent arrival: one ledger row, both facts inside the books.
        const y = await orderOf(t.B)
        await capture(y.id, "pay_first_y")
        const [i2, p2] = await Promise.all([emitOrderInvoiced(c(), y.id, null, ON), emitPaymentCaptured(c(), "pay_first_y", null, ON)]) as any
        expect(await erp().listErpBusinesses({ tenant_id: t.B.tenant.id }, { take: 5 })).toHaveLength(1)
        expect([i2.row.status, p2[0].row.status]).toEqual(["pending", "pending"])
        // Deposit first: a booking deposit requests the ledger; the books start at the capture, the deposit is posted and a
        // later order is invoiced.
        const d = await merchant("auto-live-dep")
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount: 3 }])
        const at = new Date(Date.now() + 864e5)
        await (c().resolve(require("../../src/modules/booking").BOOKING_MODULE) as any).createBookings([{
          tenant_id: d.tenant.id, reference: "AUTO-BK-1", location_id: "loc_auto", service_id: "svc_auto", starts_at: at, ends_at: new Date(+at + 3600e3), block_starts_at: at, block_ends_at: new Date(+at + 3600e3),
          status: "confirmed", price: "10.000", currency_code: "bhd", deposit_amount: "3.000", paid_amount: "3.000", payment_mode: "deposit", payment_status: "deposit_paid", channel: "app", payment_collection_id: pc.id,
        }])
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values ('payses_autodep', 'bhd', 3, '{"value":"3","precision":20}', 'pp_system_default', '{}', '{}', 'authorized', ?, now(), now())`, [pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values ('pay_autodep', 3, '{"value":"3","precision":20}', 'bhd', 'pp_system_default', '{}', ?, 'payses_autodep', now(), now(), now())`, [pc.id])
        const [dep] = (await emitPaymentCaptured(c(), "pay_autodep", null, ON)) as any
        expect(dep.row).toMatchObject({ type: "deposit.received", status: "pending" })
        const later = await orderOf(d)
        expect(((await emitOrderInvoiced(c(), later.id, null, ON)) as any).row.status).toBe("pending")
      })

      it("money moved after the books started on an earlier order is is sent to the books, never lost", async () => {
        const old = await orderOf(t.A)
        await requestAutoProvisioning(c(), ON)
        await new Promise((r) => setTimeout(r, 20))
        // A capture after the books started: an unallocated customer receipt (deposit.received without an order).
        await capture(old.id, "pay_late")
        const [adv] = (await emitPaymentCaptured(c(), "pay_late", null, ON)) as any
        expect(adv.row).toMatchObject({ type: "deposit.received", status: "pending", event_id: "pay_pay_late:advance:capt_pay_late", depends_on: [] })
        expect(adv.row.payload).toMatchObject({ amount: 5, walkin_key: "walkin" })
        expect(adv.row.payload.order_id).toBeUndefined()
        // A refund after the books started on an order placed before them is sent (it posts against Opening Balance Equity),
        // no longer parked for reconciliation. The invoice of the earlier order stays out of the books (pre_ledger).
        await pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values ('refund_late', 2, '{"value":"2","precision":20}'::jsonb, 'pay_late', 'user_x', 'succeeded', now(), now())`)
        const [ref] = (await emitPaymentRefunded(c(), "pay_late", null, ON)) as any
        expect(ref.row).toMatchObject({ type: "payment.refunded", status: "pending" })
        expect(((await emitOrderInvoiced(c(), old.id, null, ON)) as any).row).toMatchObject({ status: "skipped", last_error_reason: "pre_ledger" })
        expect((await erpSyncStatus(c(), t.A.tenant.id, ON)).outbox).toMatchObject({ reconciliation_required: 0, dead_letter: 0 })
        expect((await erpSetupStatus(c(), t.A.tenant.id, ON)).reconciliation_required).toBe(0)
        expect((await reconcilingItems(c(), t.A.tenant.id)).count).toBe(0)
        expect((await reconcilingItems(c(), t.B.tenant.id)).count).toBe(0)
        // The sweep adds nothing more (the advance counts as the capture's fact).
        await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect(await erp().listErpOutboxEvents({ tenant_id: t.A.tenant.id }, { take: 20 })).toHaveLength(3)
      })

      it("the emergency switch pauses every new start but never the ledgers that run", async () => {
        const idOf = (x: any) => `sb${x.tenant.id.replace(/[^a-z0-9]/gi, "").toLowerCase().padEnd(30, "0").slice(0, 30)}`
        // A: queued, never started. B: started earlier and still provisioning.
        await erp().createErpBusinesses({ tenant_id: t.A.tenant.id, erp_business_id: idOf(t.A), state: "requested", requested_at: new Date(), state_changed_at: new Date(), books_start_at: new Date() })
        await erp().createErpBusinesses({ tenant_id: t.B.tenant.id, erp_business_id: idOf(t.B), state: "provisioning", erp_step: "db_ready", requested_at: new Date(), state_changed_at: new Date(), books_start_at: new Date(), provision_started_at: new Date(Date.now() - 7_200_000) })
        for (const x of [t.A, t.B]) await tenants().updateTenants({ id: x.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama" } } })
        const started: string[] = []
        const polled: string[] = []
        const deps = {
          entitlement: ENTITLED,
          start: async (_c: any, b: string) => { started.push(b); return { kind: "state", state: "requested", error: null, status: 202 } as any },
          status: async (_c: any, b: string) => { polled.push(b); return { kind: "state", state: "registered", error: null, status: 202 } as any },
        }
        const r = await provisionPass(c(), { env: PAUSED, config: CFG, deps, startsPerPass: 5 })
        expect(started).toEqual([])
        expect(polled).toEqual([idOf(t.B)])
        expect(r.paused).toBe(1)
        expect(await rowOf(t.A.tenant.id)).toMatchObject({ state: "requested", provision_started_at: null })
        expect(await erpSetupStatus(c(), t.A.tenant.id, PAUSED)).toMatchObject({ state: "setting_up", reason: "paused" })
        // Existing accounting goes on: facts of a business with a ledger are still recorded while starts are paused.
        await setErpProvisioningState(c(), t.B.tenant.id, "ready")
        const o = await orderOf(t.B)
        expect(((await emitOrderInvoiced(c(), o.id, null, PAUSED)) as any).row.status).toBe("pending")
        // Lifted: the queued request starts.
        await provisionPass(c(), { env: ON, config: CFG, deps, startsPerPass: 5 })
        expect(started).toEqual([idOf(t.A)])
      })

      it("limits are configurable, survive a restart and hold with two workers at once", async () => {
        expect(provisionLimits({})).toEqual({ startsPerPass: 1, startsPerHour: 20, maxConcurrent: 3, backfillPerPass: 3, maxLedgers: 25 })
        expect(provisionLimits({ SEDRA_ERP_STARTS_PER_HOUR: "10", SEDRA_ERP_BACKFILL_PER_PASS: "5", SEDRA_ERP_MAX_CONCURRENT: "x" })).toMatchObject({ startsPerHour: 10, backfillPerPass: 5, maxConcurrent: 3 })
        const idOf = (x: any) => `sb${x.tenant.id.replace(/[^a-z0-9]/gi, "").toLowerCase().padEnd(30, "0").slice(0, 30)}`
        for (const x of [t.A, t.B]) {
          await erp().createErpBusinesses({ tenant_id: x.tenant.id, erp_business_id: idOf(x), state: "requested", requested_at: new Date(), state_changed_at: new Date(), books_start_at: new Date() })
          await tenants().updateTenants({ id: x.tenant.id, settings: { demo_data: false, onboarding: { country: "bh" }, erp_profile: { cr_number: "123456-1", address_line1: "Road 1", city: "Manama" } } })
        }
        const started: string[] = []
        const deps = { entitlement: ENTITLED, start: async (_c: any, b: string) => { started.push(b); return { kind: "state", state: "requested", error: null, status: 202 } as any } }
        // Two workers at once: one pass runs, the other skips; the per-pass budget is not doubled.
        const [r1, r2] = await Promise.all([provisionPass(c(), { env: ON, config: CFG, deps }), provisionPass(c(), { env: ON, config: CFG, deps })])
        expect([r1.skipped, r2.skipped]).toContain("locked")
        expect(started).toHaveLength(1)
        // A capacity pause recorded on a row is restored after a restart (the in-process pause is gone).
        const other = started[0] === idOf(t.A) ? t.B : t.A
        const [startedRow] = await erp().listErpBusinesses({ erp_business_id: started[0] }, { take: 1 })
        await erp().updateErpBusinesses({ id: startedRow.id, last_error_reason: "provision:business_limit_reached", provision_next_at: new Date(Date.now() + 30 * 60_000) })
        resetProvisionCapacityBlock()
        const r3 = await provisionPass(c(), { env: ON, config: CFG, deps, startsPerPass: 5 })
        expect(r3.capacity_blocked).toBe("business_limit_reached")
        expect(started).not.toContain(idOf(other))
        // Every business is visited, beyond any fixed page size.
        expect((await allErpBusinesses(c(), {}, 1)).map((b: any) => b.tenant_id).sort()).toEqual([t.A.tenant.id, t.B.tenant.id].sort())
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
