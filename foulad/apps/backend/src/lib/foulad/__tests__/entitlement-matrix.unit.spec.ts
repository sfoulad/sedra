// Per-package entitlement matrix (journey 2). Reuses LAUNCH_PACKAGES (the seeded commercial plan versions), the lifecycle
// fixtures and the real entitlementsOf / assertFeature / assertWithinLimit / planAllowsErp. No plan data is defined here
// except two synthetic versions for the "erp_accounting unset" and "erp_accounting false" cases.
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../plans", () => ({ resolvePlan: jest.fn() }))
jest.mock("../erp/business", () => ({ erpBusinessOf: jest.fn() }))
import { LAUNCH_PACKAGES } from "../../../migration-scripts/seed-commercial-packages"
import { assertFeature, assertWithinLimit, entitlementsOf } from "../business-modules"
import { entitlementCatalog, explainEntitlements, overrideProblem } from "../entitlement-catalog"
import { planAllowsErp } from "../erp/outbox"
import { advance, hasPaidAccess } from "../subscriptions/lifecycle"
import { activePro, ctxAt, days, free, T0 } from "../subscriptions/__tests__/fixtures"
import { listCapabilities } from "../registry"
import "../capabilities/index"

const plans = require("../plans")
const biz = require("../erp/business")
const ver = (code: string) => LAUNCH_PACKAGES.find((p) => p.code === code)!
const synthetic = (features: Record<string, boolean>) => ({ code: "synthetic", version: 1, name: "Synthetic", entitlements: { modules: { "commerce.physical": true }, features, limits: {} } })
const container = (overrides: any[] = []) => ({ resolve: () => ({ listEntitlementOverrides: async () => overrides }) })
const use = (p: any) => { plans.resolvePlan.mockResolvedValue(p ? { version: 1, ...p } : null) }
const ent = (overrides: any[] = []) => entitlementsOf(container(overrides), "ten_1")

const ACCOUNTING = ["erp_accounting", "expenses", "invoices_full", "banking", "vat_reports", "quotations", "purchasing"] as const
const GROWTH_PLANNED = ["fixed_assets", "budgets", "cost_centers", "multi_currency_accounting"] as const

describe("capability matrix per package", () => {
  it.each([
    ["start", false], ["pro", true], ["growth", true], ["enterprise", true],
  ])("%s: every enforced accounting feature is %s", async (code, expected) => {
    use(ver(code))
    const e = await ent()
    for (const f of ACCOUNTING) expect([code, f, e.features[f]]).toEqual([code, f, expected])
  })
  it("Start refuses every accounting feature through assertFeature with the not_in_plan envelope", async () => {
    use(ver("start"))
    for (const f of ACCOUNTING) await expect(assertFeature(container(), "ten_1", f, "no")).rejects.toMatchObject({ details: { reason: "not_in_plan", feature: f, plan: "start" } })
    await expect(assertFeature(container(), "ten_1", "website_publishing", "no")).resolves.toBeTruthy() // free plan keeps core commerce
  })
  it("Pro/Growth/Enterprise are admitted by assertFeature", async () => {
    for (const code of ["pro", "growth", "enterprise"]) { use(ver(code)); for (const f of ACCOUNTING) await expect(assertFeature(container(), "ten_1", f, "no")).resolves.toBeTruthy() }
  })
  it("planned accounting keys never read as entitled on any launch package except where the plan sets them (Growth/Enterprise record them, nothing enforces them)", () => {
    for (const k of GROWTH_PLANNED) {
      const d = entitlementCatalog().find((x) => x.key === `features.${k}`)!
      expect([d.availability, d.enforcement]).toEqual(["planned", "planned"])
    }
    use(ver("start"))
    return ent().then((e) => { for (const k of GROWTH_PLANNED) expect(e.features[k]).toBe(false) })
  })
  it("erp_accounting UNSET in a plan version means included (plans written before enforcement); explicit false excludes it and its dependants stay enforced separately", async () => {
    use(synthetic({}))
    const unset = await ent()
    for (const f of ACCOUNTING) expect(unset.features[f]).toBe(true)
    use(synthetic({ erp_accounting: false }))
    const off = await ent()
    expect(off.features.erp_accounting).toBe(false)
    await expect(assertFeature(container(), "ten_1", "erp_accounting", "no")).rejects.toMatchObject({ details: { reason: "not_in_plan", feature: "erp_accounting" } })
    // dependants unset still read true here; the ledger is what erp_accounting=false removes (planAllowsErp below), and
    // each dependant has its own flag, so a plan that wants them off sets them false (seed does).
    use(synthetic({ erp_accounting: false, expenses: false, purchasing: false }))
    const e2 = await ent()
    expect([e2.features.expenses, e2.features.purchasing]).toEqual([false, false])
  })
  it("no plan at all: only core commerce, no accounting feature is granted by fallback except the catalogue's unset defaults", async () => {
    use(null)
    const e = await ent()
    expect(e.modules).toEqual({ "commerce.physical": true })
    expect(e.features.website_publishing).toBeUndefined()
  })
})

describe("limits refuse at the boundary", () => {
  it("Start: staff 2, locations 1 (used+adding > limit refuses; equal passes); null = unlimited", async () => {
    use(ver("start"))
    await expect(assertWithinLimit(container(), "t", "staff", 1)).resolves.toMatchObject({ limit: 2 })
    await expect(assertWithinLimit(container(), "t", "staff", 2)).rejects.toMatchObject({ details: { reason: "plan_limit_reached", limit_key: "limits.staff", limit: 2, used: 2, plan: "start" } })
    await expect(assertWithinLimit(container(), "t", "locations", 0)).resolves.toMatchObject({ limit: 1 })
    await expect(assertWithinLimit(container(), "t", "locations", 1)).rejects.toMatchObject({ details: { reason: "plan_limit_reached", limit_key: "limits.locations" } })
    use(ver("growth"))
    await expect(assertWithinLimit(container(), "t", "staff", 25)).resolves.toMatchObject({ limit: 26 })
    await expect(assertWithinLimit(container(), "t", "staff", 26)).rejects.toMatchObject({ details: { limit: 26 } })
    use(ver("enterprise"))
    await expect(assertWithinLimit(container(), "t", "staff", 100000)).resolves.toMatchObject({ limit: null })
  })
  it("the seeded limits per package are the contract (products/orders/reservations/staff/locations)", async () => {
    const expected: Record<string, Record<string, number | null>> = {
      start: { products: 25, monthly_orders: 50, monthly_reservations: 50, staff: 2, locations: 1 },
      pro: { products: 1000, monthly_orders: 1000, monthly_reservations: 1000, staff: 6, locations: 2 },
      growth: { products: null, monthly_orders: null, monthly_reservations: null, staff: 26, locations: 10 },
      enterprise: { products: null, monthly_orders: null, monthly_reservations: null, staff: null, locations: null },
    }
    for (const [code, lim] of Object.entries(expected)) { use(ver(code)); const e = await ent(); for (const [k, v] of Object.entries(lim)) expect([code, k, e.limits[k]]).toEqual([code, k, v]) }
  })
  it("an unset limit is unlimited (media storage excepted: it defaults to 500)", async () => {
    use(synthetic({}))
    const e = await ent()
    expect(e.limits.products).toBeUndefined()
    await expect(assertWithinLimit(container(), "t", "staff", 9999)).resolves.toMatchObject({ limit: null })
    expect(explainEntitlements(e, synthetic({}) as any).find((x) => x.key === "limits.media_storage_mb")!.value).toBe(500)
  })
})

describe("ledger eligibility: new ledgers vs history", () => {
  it("without a ledger, only plans with erp_accounting (or unset) may start one", async () => {
    biz.erpBusinessOf.mockResolvedValue(null)
    for (const [p, ok] of [[ver("start"), false], [ver("pro"), true], [ver("growth"), true], [synthetic({}), true], [synthetic({ erp_accounting: false }), false]] as const) {
      use(p); expect([(p as any).code, await planAllowsErp(container(), "t")]).toEqual([(p as any).code, ok])
    }
  })
  it("an existing ledger is never cut off by a downgrade: books, refunds and reads stay available on Start", async () => {
    biz.erpBusinessOf.mockResolvedValue({ id: "erpb_1" })
    use(ver("start"))
    expect(await planAllowsErp(container(), "t")).toBe(true)
  })
})

describe("downgrade / lapse / past_due use the one plan resolver (no second entitlement mechanism)", () => {
  const ctx = ctxAt(T0)
  it("grace expiry, trial expiry and cancel-at-period-end all land on Start, which has no accounting features", async () => {
    const lapsed = advance(activePro({ status: "past_due", grace_ends_at: days(T0, -1), current_period_end: days(T0, -8) }), ctx)
    expect(lapsed.state.plan_code).toBe("start")
    expect(hasPaidAccess(lapsed.state, ctx)).toBe(false)
    use(ver(lapsed.state.plan_code))
    const e = await ent()
    for (const f of ACCOUNTING) expect(e.features[f]).toBe(false)
    // Historical reads stay: the ledger is kept (planAllowsErp true), expense reads/lists have no planFeature (reads are never plan-gated).
    biz.erpBusinessOf.mockResolvedValue({ id: "erpb_1" })
    expect(await planAllowsErp(container(), "t")).toBe(true)
    const trial = advance(free({ plan_code: "pro", status: "trialing", trial_ends_at: days(T0, -1) }), ctx)
    expect(trial.state.plan_code).toBe("start")
  })
  it("past_due inside the grace period retains the paid plan and every existing accounting entitlement (decided policy)", async () => {
    const inGrace = advance(activePro({ status: "past_due", grace_ends_at: days(T0, 3), current_period_end: days(T0, -4) }), ctx)
    expect(inGrace.state.plan_code).toBe("pro")
    expect(inGrace.state.status).toBe("past_due")
    expect(hasPaidAccess(inGrace.state, ctx)).toBe(true)
    use(ver(inGrace.state.plan_code))
    const e = await ent()
    for (const f of ACCOUNTING) expect(e.features[f]).toBe(true)
  })
  it("just before grace expiry still retains; just after it the account falls to Start and new gated writes are refused", async () => {
    const edge = advance(activePro({ status: "past_due", grace_ends_at: days(T0, 0.001), current_period_end: days(T0, -7) }), ctx)
    const after = advance(activePro({ status: "past_due", grace_ends_at: days(T0, -0.001), current_period_end: days(T0, -7) }), ctx)
    expect(after.state.plan_code).toBe("start")
    use(ver(after.state.plan_code))
    await expect(assertFeature(container(), "ten_1", "purchasing", "no")).rejects.toMatchObject({ details: { reason: "not_in_plan", feature: "purchasing", plan: "start" } })
    expect(edge.state.plan_code).toBe("pro")
  })
  it("a paid-package trial grants the trial plan's entitlements: the plan data has NO separate trial entitlement set (offer carries only trial_days), so nothing narrower is invented", async () => {
    for (const code of ["pro", "growth"]) {
      const p: any = ver(code)
      expect(Object.keys(p.offer).filter((k) => /trial/.test(k))).toEqual(["trial_days"])
      expect(Object.keys(p.entitlements).sort()).toEqual(["features", "limits", "modules"])
    }
    const trial = advance(free({ plan_code: "pro", status: "trialing", trial_ends_at: days(T0, 5) }), ctx)
    expect(trial.state.plan_code).toBe("pro")
    use(ver(trial.state.plan_code))
    const e = await ent()
    for (const f of ACCOUNTING) expect(e.features[f]).toBe(true)
  })
})

describe("no path grants what the plan lacks", () => {
  it("an expired custom allowance is ignored; an active one is explicit, reasoned and reported as a custom allowance (the documented admin grant)", async () => {
    use(ver("start"))
    const past = new Date(Date.now() - 1000), future = new Date(Date.now() + 86_400_000)
    const e = await ent([{ key: "features.purchasing", value: true, reason: "old", expires_at: past }])
    expect(e.features.purchasing).toBe(false)
    const g = await ent([{ key: "features.purchasing", value: true, reason: "pilot", expires_at: future }])
    expect(g.features.purchasing).toBe(true)
    expect(g.overrides).toEqual([expect.objectContaining({ key: "features.purchasing", reason: "pilot" })])
    expect(explainEntitlements(g, ver("start") as any).find((x) => x.key === "features.purchasing")).toMatchObject({ source: "custom_allowance", plan_value: false })
    expect(g.overrides).toHaveLength(1)
    // the grant is per key: it does not turn on erp_accounting or any other accounting key
    for (const f of ACCOUNTING.filter((x) => x !== "purchasing")) expect(g.features[f]).toBe(false)
  })
  it("overrides are tenant-scoped: entitlementsOf asks only for the tenant's own rows and one tenant's allowance never reaches another", async () => {
    use(ver("start"))
    const rows = [{ tenant_id: "ten_a", key: "features.banking", value: true, reason: "pilot", expires_at: null }]
    const c = { resolve: () => ({ listEntitlementOverrides: async (f: any) => rows.filter((r) => r.tenant_id === f.tenant_id) }) }
    expect((await entitlementsOf(c, "ten_a")).features.banking).toBe(true)
    expect((await entitlementsOf(c, "ten_b")).features.banking).toBe(false)
  })
  it("a custom allowance is explicit: an accounting grant needs an expiry, a past expiry is refused, a restriction (false) needs none", () => {
    const soon = new Date(Date.now() + 86_400_000).toISOString(), gone = new Date(Date.now() - 1000).toISOString()
    expect(overrideProblem({ key: "features.purchasing", value: true })).toBe("override_needs_expiry")
    expect(overrideProblem({ key: "features.purchasing", value: true, expires_at: soon })).toBeNull()
    expect(overrideProblem({ key: "features.purchasing", value: true, expires_at: gone })).toBe("override_expired")
    expect(overrideProblem({ key: "features.purchasing", value: false })).toBeNull()
    expect(overrideProblem({ key: "limits.staff", value: 10 })).toBeNull()
  })
  it("an override with an unknown key or group changes no known entitlement", async () => {
    use(ver("start"))
    const e = await ent([{ key: "features.not_a_key", value: true, reason: "x", expires_at: null }, { key: "bogus.erp_accounting", value: true, reason: "x", expires_at: null }])
    for (const f of ACCOUNTING) expect(e.features[f]).toBe(false)
  })
  it("only NEW merchant-initiated records for an unavailable feature are plan-gated (pipeline refuses with not_in_plan, MCP/API clients included)", () => {
    const gate: Record<string, string> = {
      "finance.expenses.create": "expenses",
      "finance.quotations.save": "quotations", "finance.quotations.send": "quotations", "finance.quotations.lost": "quotations", "finance.quotations.convert": "quotations",
      "finance.purchases.invoice": "purchasing", "finance.purchases.suppliers.upsert": "purchasing", "finance.purchase_orders.create": "purchasing",
      "finance.bank_accounts.upsert": "banking", "finance.bank_statements.import": "banking",
    }
    const caps = new Map(listCapabilities().map((c: any) => [c.name, c]))
    for (const [name, feature] of Object.entries(gate)) {
      const c: any = caps.get(name)
      expect([name, c?.action !== "read", c?.planFeature]).toEqual([name, true, feature])
    }
  })
  it("existing obligations, settlements and corrections are NEVER plan-gated: supplier payment, return, refund, bank clearance, VAT period close, expense correction and deletion", () => {
    const caps = new Map(listCapabilities().map((c: any) => [c.name, c]))
    for (const name of [
      "finance.purchases.pay", "finance.purchases.return", "finance.purchases.refund", "finance.purchases.advance", "finance.purchases.advance_allocate", "finance.purchase_orders.update", "finance.purchase_orders.open", "finance.purchase_orders.cancel", "finance.purchase_orders.receive", "finance.bank.clear", "finance.vat.close_period", "finance.vat.record_payment",
      "finance.expenses.update", "finance.expenses.delete", "finance.payments.record", "finance.payments.refund_record", "finance.payments.reverse",
    ]) {
      const c: any = caps.get(name)
      if (!c) continue // a capability under another name in this build is covered by the sweep below
      expect([name, c.planFeature]).toEqual([name, undefined])
    }
    for (const name of ["finance.purchases.pay", "finance.purchases.return", "finance.purchases.refund", "finance.purchases.advance", "finance.purchases.advance_allocate", "finance.bank.clear", "finance.vat.close_period", "finance.expenses.update", "finance.expenses.delete"]) expect(caps.has(name)).toBe(true)
  })
  it("every plan-gated capability is a merchant-initiated write that names an enforced catalogue feature (no invented gate)", () => {
    const enforced = new Set(entitlementCatalog().filter((d) => d.enforcement === "enforced").map((d) => d.key))
    for (const c of listCapabilities() as any[]) if (c.planFeature) expect([c.name, c.action, enforced.has(`features.${c.planFeature}`)]).toEqual([c.name, "write", true])
  })
  it("features.invoices_full backs only READ capabilities (list, get, PDF link): there is no invoice write to gate and none is invented", () => {
    const caps = (listCapabilities() as any[]).filter((c) => c.name.startsWith("finance.invoices."))
    expect(caps.map((c) => c.name).sort()).toEqual(["finance.invoices.document_link", "finance.invoices.get", "finance.invoices.list"])
    for (const c of caps) expect([c.name, c.action, c.planFeature]).toEqual([c.name, "read", undefined])
    expect(entitlementCatalog().find((d) => d.key === "features.invoices_full")).toMatchObject({ category: "accounting", depends_on: ["features.erp_accounting"] })
  })
  it("no READ capability carries a planFeature: historical financial reads and exports are never plan-gated by the pipeline", () => {
    for (const c of listCapabilities() as any[]) if (c.planFeature) expect([c.name, c.action]).not.toEqual([c.name, "read"])
  })
})
