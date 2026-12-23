jest.mock("../plans", () => ({ resolvePlan: async () => null }))
import { assertFeature } from "../business-modules"
import { releaseLabel } from "../commercial-catalogue"
import { entitlementCatalog, FEATURE_UNSET_VALUES } from "../entitlement-catalog"
import { PERMISSIONS, hasPermission, permissionCatalog } from "../permissions"
import { LAUNCH_PACKAGES } from "../../../migration-scripts/seed-commercial-packages"

/** Finance catalogue entries and default permissions (accounting itself stays in ERP). */
const ERP_KEYS = ["invoices_full", "banking", "quotations", "purchasing", "vat_reports"] as const
const def = (id: string) => entitlementCatalog().find((d) => d.key === `features.${id}`)!

describe("catalogue", () => {
  it("the implemented finance keys are available, enforced, beta, default to included and depend on the ERP ledger", () => {
    for (const id of ERP_KEYS) {
      expect(def(id)).toMatchObject({ kind: "feature", category: "accounting", availability: "available", enforcement: "enforced", depends_on: ["features.erp_accounting"], unset_value: true, beta: true })
      expect(releaseLabel(def(id))).toEqual({ label: "beta", beta: true })
      expect(FEATURE_UNSET_VALUES[id]).toBe(true)
    }
  })
  it("finance keys without an end-to-end Core capability stay planned ('coming')", () => {
    for (const id of ["installments", "fixed_assets", "budgets", "cost_centers", "multi_currency_accounting"]) {
      expect(def(id)).toMatchObject({ availability: "planned", enforcement: "planned" })
      expect(releaseLabel(def(id))).toEqual({ label: "coming", beta: false })
      expect(FEATURE_UNSET_VALUES[id]).toBeUndefined()
    }
  })
  it("a plan that leaves a finance key unset includes it; an explicit false refuses with not_in_plan", async () => {
    const plans = require("../plans")
    const container = { resolve: () => ({ listEntitlementOverrides: async () => [] }) }
    for (const id of ERP_KEYS) {
      plans.resolvePlan = async () => ({ code: "p", version: 1, name: "P", entitlements: { modules: {}, features: {}, limits: {} } })
      await expect(assertFeature(container, "ten_a", id, "x")).resolves.toBeDefined()
      plans.resolvePlan = async () => ({ code: "p", version: 1, name: "P", entitlements: { modules: {}, features: { [id]: false }, limits: {} } })
      await expect(assertFeature(container, "ten_a", id, "x")).rejects.toMatchObject({ details: { reason: "not_in_plan", feature: id } })
    }
  })
  it("vat_reports is named in both languages", () => {
    expect(def("vat_reports").name).toEqual({ en: "VAT reports", ar: "تقارير ضريبة القيمة المضافة" })
  })
  it("Pro and Growth packages include every finance key including vat_reports; Start none", () => {
    const f = (code: string) => (LAUNCH_PACKAGES.find((p) => p.code === code)!.entitlements.features as any)
    for (const code of ["pro", "growth"]) for (const id of ERP_KEYS) expect(f(code)[id]).toBe(true)
    for (const id of ERP_KEYS) expect(f("start")[id]).toBe(false)
  })
  it("every key a launch package sets exists in the catalogue", () => {
    const known = new Set(entitlementCatalog().map((d) => d.key))
    for (const p of LAUNCH_PACKAGES) for (const k of Object.keys(p.entitlements.features)) expect(known.has(`features.${k}`)).toBe(true)
  })
})

describe("default permissions", () => {
  const expected = { "invoices.issue": "manager", "quotations.manage": "operator", "banking.manage": "manager", "banking.reconcile": "manager", "purchasing.manage": "manager", "vat.manage": "manager" } as const
  it("have the planned default roles and en/ar labels", () => {
    for (const [k, role] of Object.entries(expected)) {
      const p = (PERMISSIONS as any)[k]
      expect(p.default_min_role).toBe(role)
      expect(p.label.en).toBeTruthy()
      expect(p.label.ar).toMatch(/[؀-ۿ]/)
      expect(p.description.length).toBeGreaterThan(20)
      expect(permissionCatalog().some((c) => c.key === k)).toBe(true)
    }
  })
  it("resolve per role; machines never hold them", () => {
    const t = { id: "ten_a", settings: {} }
    const user = (role: any) => ({ type: "user" as const, id: "u", scopes: "*" as const, platformAdmin: false, memberships: { ten_a: role } })
    expect(hasPermission(user("operator") as any, t, "quotations.manage" as any)).toBe(true)
    expect(hasPermission(user("viewer") as any, t, "quotations.manage" as any)).toBe(false)
    expect(hasPermission(user("operator") as any, t, "invoices.issue" as any)).toBe(false)
    expect(hasPermission(user("manager") as any, t, "invoices.issue" as any)).toBe(true)
    expect(hasPermission({ type: "api_client", id: "a", scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } } as any, t, "banking.manage" as any)).toBe(false)
  })
})
