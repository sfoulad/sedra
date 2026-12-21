import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { BILLING_MODULE } from "../../src/modules/billing"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { cachedEntitlements, entitlementsOf, invalidateModuleGate } from "../../src/lib/foulad/business-modules"
import { assignPlan, migratePlanVersion, resolvePlan } from "../../src/lib/foulad/plans"
import { ensureAccount, updateAccount } from "../../src/lib/foulad/billing"
import { createConnection } from "../../src/lib/foulad/ai-connections"
import { erpEligible, planAllowsErp } from "../../src/lib/foulad/erp/outbox"
import { ensureErpBusiness } from "../../src/lib/foulad/erp/business"
import { writeTenantSettingKeys } from "../../src/lib/foulad/tenant-settings"
import { pinPlanVersions } from "../../src/migration-scripts/pin-plan-versions"
import { explainEntitlements } from "../../src/lib/foulad/entitlement-catalog"

jest.setTimeout(240 * 1000)

/**
 * Commercial engine foundation on real Postgres: plan versions are pinned per business (a new version never changes an
 * existing business until an audited migration), one writer keeps settings and the billing account in step, and the plan
 * gates for external AI (every API-client call and every new connection), expenses (writes only) and ERP accounting (new
 * ledgers only; an existing ledger is never cut off). Features enforced after plans existed stay included when a plan
 * does not set them.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("commercial entitlements foundation", () => {
      let shop: any
      const owner = () => ({ type: "user" as const, id: "user_it_ce_owner", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "owner" as const } })
      const agent = () => ({ type: "api_client" as const, id: "apic_it_ce", scopes: ALL_SCOPES.filter((x) => x !== "payments:sensitive"), platformAdmin: false, memberships: { [shop.tenant.id]: "manager" as const } })
      let n = 0
      const run = (actor: any, capability: string, input: any) =>
        invokeCapability(getContainer(), actor, { capability, tenant: "ce-shop", input, idempotency_key: `it-ce-${++n}-${Date.now()}` }, { channel: actor.type === "api_client" ? "mcp" : "app" }) as Promise<any>
      const plans = () => getContainer().resolve(BUSINESS_MODULE) as any
      const newVersion = async (code: string, features: Record<string, boolean>, limits: Record<string, number | null> = {}) => {
        const prev = await plans().listPlans({ code }, { take: 1, order: { version: "DESC" } })
        return plans().createPlans({ code, name: code, version: (prev[0]?.version ?? 0) + 1, status: "active", classification: "commercial", entitlements: { modules: { "commerce.physical": true }, features, limits }, prices: null, is_default: false })
      }
      const settings = async () => {
        const t = await (getContainer().resolve(TENANT_MODULE) as any).retrieveTenant(shop.tenant.id)
        return typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings
      }

      beforeEach(async () => {
        shop = await provisionTenant(getContainer(), { handle: "ce-shop", name: "Commercial Shop", currency_code: "bhd" } as any)
      })

      it("pins the assigned version; a new version changes nothing until an explicit migration", async () => {
        const c = getContainer()
        await newVersion("ce-pro", { custom_domains: true }, { staff: 6 })
        await assignPlan(c, shop.tenant.id, "ce-pro")
        expect(await settings()).toMatchObject({ plan_code: "ce-pro", plan_version: 1 })

        await newVersion("ce-pro", { custom_domains: false }, { staff: 3 })
        invalidateModuleGate(shop.tenant.id)
        let ent = await entitlementsOf(c, shop.tenant.id)
        expect(ent.plan).toMatchObject({ code: "ce-pro", version: 1 })
        expect(ent.limits.staff).toBe(6)

        // Retiring the pinned version does not move the business either.
        const [v1] = await plans().listPlans({ code: "ce-pro", version: 1 }, { take: 1 })
        await plans().updatePlans({ id: v1.id, status: "retired" })
        expect((await resolvePlan(c, shop.tenant.id)).version).toBe(1)

        const r = await migratePlanVersion(c, "ce-pro", { from_version: 1 })
        expect(r).toMatchObject({ to_version: 2, moved: 1, businesses: [{ tenant_id: shop.tenant.id, from_version: 1 }] })
        ent = await entitlementsOf(c, shop.tenant.id)
        expect(ent.plan!.version).toBe(2)
        expect(ent.limits.staff).toBe(3)

        // A retired version can no longer be assigned.
        await expect(assignPlan(c, shop.tenant.id, "ce-pro", { version: 1 })).rejects.toMatchObject({ code: "not_found" })
      })

      it("keeps the billing account's plan copy in step through the one writer", async () => {
        const c = getContainer()
        await newVersion("ce-start", {})
        await newVersion("ce-growth", {})
        await ensureAccount(c, shop.tenant.id)
        await updateAccount(c, shop.tenant.id, { plan_code: "ce-growth" })
        const [a] = await (c.resolve(BILLING_MODULE) as any).listBillingAccounts({ tenant_id: shop.tenant.id }, { take: 1 })
        expect(a.plan_code).toBe("ce-growth")
        expect(await settings()).toMatchObject({ plan_code: "ce-growth", plan_version: 1 })
        await assignPlan(c, shop.tenant.id, "ce-start")
        const [b] = await (c.resolve(BILLING_MODULE) as any).listBillingAccounts({ tenant_id: shop.tenant.id }, { take: 1 })
        expect(b.plan_code).toBe("ce-start")
      })

      it("external AI: unset means included; an explicit exclusion refuses every API-client call and new connections", async () => {
        const c = getContainer()
        await newVersion("ce-legacy", {})
        await assignPlan(c, shop.tenant.id, "ce-legacy")
        const ok = await run(agent(), "finance.expenses.list", {})
        expect(ok.ok).toBe(true)
        const def = explainEntitlements(await entitlementsOf(c, shop.tenant.id), (await resolvePlan(c, shop.tenant.id))).find((d) => d.key === "features.ai_integrations")!
        expect(def).toMatchObject({ value: true, source: "plan", state: "included" })

        await newVersion("ce-start2", { ai_integrations: false })
        await assignPlan(c, shop.tenant.id, "ce-start2")
        const refused = await run(agent(), "finance.expenses.list", {})
        expect(refused.error).toMatchObject({ code: "forbidden", details: { reason: "not_in_plan", feature: "ai_integrations", plan: "ce-start2" } })
        // People are unaffected.
        expect((await run(owner(), "finance.expenses.list", {})).ok).toBe(true)
        await expect(createConnection(c, owner() as any, shop.tenant.id, { access: "read_only" })).rejects.toMatchObject({ code: "forbidden", details: { feature: "ai_integrations" } })
      })

      it("expenses: excluded plans refuse writes and keep reads", async () => {
        const c = getContainer()
        await newVersion("ce-noexp", { expenses: false })
        await assignPlan(c, shop.tenant.id, "ce-noexp")
        const today = new Date().toISOString().slice(0, 10)
        const w = await run(owner(), "finance.expenses.create", { date: today, amount: 1, category: "rent", payment_method: "cash" })
        expect(w.error).toMatchObject({ code: "forbidden", details: { reason: "not_in_plan", feature: "expenses" } })
        expect((await run(owner(), "finance.expenses.list", {})).ok).toBe(true)
      })

      it("entitlement policy: a plan without the features refuses NEW records but never plan-gates obligations, settlements or corrections", async () => {
        const c = getContainer()
        await newVersion("ce-lapsed", { erp_accounting: false, expenses: false, purchasing: false, banking: false, vat_reports: false })
        await assignPlan(c, shop.tenant.id, "ce-lapsed")
        const notInPlan = (r: any) => r.error?.details?.reason === "not_in_plan"
        const bill = { event_id: "bill-ce-0001", date: "2026-12-01", supplier_id: "sup-1", lines: [{ sku: "A", qty: "1", price: "1.000" }] }
        // New merchant-initiated records are refused with the not_in_plan envelope.
        expect((await run(owner(), "finance.purchases.invoice", bill)).error).toMatchObject({ code: "forbidden", details: { reason: "not_in_plan", feature: "purchasing" } })
        expect((await run(owner(), "finance.bank_accounts.upsert", { code: "BANK1", account_name: "Main", bank_name: "Bank" })).error).toMatchObject({ details: { reason: "not_in_plan", feature: "banking" } })
        // Settlements and corrections are not plan-gated: whatever they answer, it is never not_in_plan.
        expect(notInPlan(await run(owner(), "finance.purchases.pay", { event_id: "pay-ce-0001", date: "2026-12-02", purchase_event_id: "bill-ce-0001", amount: "1.000", paid_from: "bank" }))).toBe(false)
        expect(notInPlan(await run(owner(), "finance.bank.clear", { date: "2026-12-02", event_ids: ["pay-ce-0001"] }))).toBe(false)
        expect(notInPlan(await run(owner(), "finance.vat.close_period", { period_start: "2026-10-01", period_end: "2026-12-31", return_reference: "VAT-1" }))).toBe(false)
        expect(notInPlan(await run(owner(), "finance.expenses.delete", { id: "exp_missing" }))).toBe(false)
        // Reads stay open.
        expect((await run(owner(), "finance.expenses.list", {})).ok).toBe(true)
      })

      it("ERP accounting: no new ledger without it; an existing ledger is never cut off", async () => {
        const c = getContainer()
        const env = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" }
        await writeTenantSettingKeys(c, shop.tenant.id, { test_business: true })
        await newVersion("ce-noerp", { erp_accounting: false })
        await assignPlan(c, shop.tenant.id, "ce-noerp")
        invalidateModuleGate(shop.tenant.id)
        expect(await erpEligible(c, shop.tenant.id, env)).toMatchObject({ ok: false, reason: "not_in_plan" })
        await ensureErpBusiness(c, shop.tenant.id)
        expect((await erpEligible(c, shop.tenant.id, env)).ok).toBe(true)
      })

      it("a downgrade keeps the ledger syncing and its records readable, while plan entitlements still refuse new writes", async () => {
        const c = getContainer()
        const env = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" }
        await writeTenantSettingKeys(c, shop.tenant.id, { test_business: true })
        await ensureErpBusiness(c, shop.tenant.id)
        await newVersion("ce-down", { erp_accounting: false, expenses: false })
        await assignPlan(c, shop.tenant.id, "ce-down")
        invalidateModuleGate(shop.tenant.id)
        // Financial synchronisation continues: the existing ledger is never cut off and nothing is deleted.
        expect((await erpEligible(c, shop.tenant.id, env)).ok).toBe(true)
        expect(await (c.resolve(ERP_MODULE) as any).listErpBusinesses({ tenant_id: shop.tenant.id }, { take: 2 })).toHaveLength(1)
        // Commercial entitlements are enforced on their own: a write of an excluded feature is refused...
        const today = new Date().toISOString().slice(0, 10)
        const w = await run(owner(), "finance.expenses.create", { date: today, amount: 1, category: "rent", payment_method: "cash" })
        expect(w.error).toMatchObject({ code: "forbidden", details: { reason: "not_in_plan", feature: "expenses" } })
        // ...while the records stay readable (reads are never plan-gated).
        expect((await run(owner(), "finance.expenses.list", {})).ok).toBe(true)
        expect((await run(owner(), "accounting.setup_status", {})).ok).toBe(true)
      })

      it("external AI on capabilities without a business: refused when no business of the credential includes it; comparisons skip excluded businesses", async () => {
        const c = getContainer()
        const other = await provisionTenant(c, { handle: `ce-other-${Date.now()}`, name: "Other", currency_code: "bhd" } as any)
        await newVersion("ce-noai", { ai_integrations: false })
        await assignPlan(c, shop.tenant.id, "ce-noai")
        const call = (actor: any, capability: string) => invokeCapability(c, actor, { capability, input: {}, idempotency_key: `it-ce-tl-${++n}-${Date.now()}` } as any, { channel: "mcp" }) as Promise<any>
        for (const cap of ["platform.whoami", "tenants.list", "reports.compare_businesses"]) {
          const r = await call(agent(), cap)
          expect(r.error).toMatchObject({ code: "forbidden", details: { reason: "not_in_plan", feature: "ai_integrations" } })
        }
        // A credential that also serves an included business keeps working, and never sees the excluded one's figures.
        const both = { ...agent(), memberships: { [shop.tenant.id]: "manager" as const, [other.tenant.id]: "manager" as const } }
        const r = await call(both, "reports.compare_businesses")
        expect(r.ok).toBe(true)
        const handles = r.data.businesses.map((b: any) => b.tenant)
        expect(handles).toContain(other.tenant.handle)
        expect(handles).not.toContain("ce-shop")
      })

      it("ERP accounting: new ledgers read the plan fresh, not through the gate cache", async () => {
        const c = getContainer()
        await newVersion("ce-erp", { erp_accounting: true })
        await assignPlan(c, shop.tenant.id, "ce-erp")
        expect((await cachedEntitlements(c, shop.tenant.id)).features.erp_accounting).toBe(true)
        // Another replica downgrades: this process's cache still says included.
        await newVersion("ce-erp-off", { erp_accounting: false })
        await writeTenantSettingKeys(c, shop.tenant.id, { plan_code: "ce-erp-off", plan_version: 1 })
        expect((await cachedEntitlements(c, shop.tenant.id)).features.erp_accounting).toBe(true)
        expect(await planAllowsErp(c, shop.tenant.id)).toBe(false)
        // An existing ledger is still never cut off.
        await ensureErpBusiness(c, shop.tenant.id)
        expect(await planAllowsErp(c, shop.tenant.id)).toBe(true)
      })

      it("backfill pins every business to the version it resolves to today", async () => {
        const c = getContainer()
        await newVersion("ce-old", { custom_domains: true })
        await writeTenantSettingKeys(c, shop.tenant.id, { plan_code: "ce-old" }, ["plan_version"])
        await newVersion("ce-old", { custom_domains: false })
        const r = await pinPlanVersions(c)
        expect(r.pinned).toBeGreaterThanOrEqual(1)
        expect(await settings()).toMatchObject({ plan_code: "ce-old", plan_version: 2 })
        const again = await pinPlanVersions(c)
        expect(again.pinned).toBe(0)
      })
    })
  },
})
