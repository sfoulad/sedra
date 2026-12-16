import { ledgerEntitlement } from "../erp/entitlement"
import { BILLING_MODULE } from "../../../modules/billing"
import { ERP_MODULE } from "../../../modules/erp"

jest.mock("../plans", () => ({ resolvePlan: jest.fn(async () => ({ code: "pro", prices: {} })) }))
jest.mock("../billing", () => ({ priceOf: jest.fn((_p: any, cycle: string) => (cycle === "monthly" ? "9.900" : "99.000")) }))

const container = (o: { account?: any; first?: any }) => ({
  resolve: (k: string) => {
    if (k === BILLING_MODULE) return { listBillingAccounts: async () => (o.account ? [o.account] : []) }
    if (k === ERP_MODULE) return { listErpOutboxEvents: async (_f: any, cfg: any) => { expect(cfg).toMatchObject({ take: 1, order: { created_at: "ASC" } }); return o.first ? [o.first] : [] } }
    throw new Error(`unexpected ${k}`)
  },
})
const tenant = (settings: any = {}) => ({ id: "ten_1", settings })

describe("ledger entitlement (lazy provisioning, shared-database ERP contract)", () => {
  it("a paid plan names the billing account", async () => {
    const e = await ledgerEntitlement(container({ account: { id: "bacc_1", status: "active", plan_code: "pro", currency_code: "bhd" } }), tenant())
    expect(e).toEqual({ basis: "paid_plan", reference: "bacc_1" })
  })
  it("a complimentary, suspended or cancelled plan is not a paid plan", async () => {
    for (const status of ["complimentary", "suspended", "cancelled"]) {
      expect(await ledgerEntitlement(container({ account: { id: "bacc_1", status, plan_code: "pro" } }), tenant())).toBeNull()
    }
  })
  it("a free plan is not a paid plan", async () => {
    const billing = require("../billing")
    billing.priceOf.mockImplementation(() => "0.000")
    expect(await ledgerEntitlement(container({ account: { id: "bacc_1", status: "active", plan_code: "start" } }), tenant())).toBeNull()
    billing.priceOf.mockImplementation((_p: any, cycle: string) => (cycle === "monthly" ? "9.900" : "99.000"))
  })
  it("an explicit opt-in (settings, string or object) is named with the business id only", async () => {
    expect(await ledgerEntitlement(container({}), tenant({ erp_profile: { auto_provision: true } }))).toEqual({ basis: "opt_in", reference: "settings.erp_profile.auto_provision:ten_1" })
    expect(await ledgerEntitlement(container({}), tenant(JSON.stringify({ erp_profile: { auto_provision: true } })))).toEqual({ basis: "opt_in", reference: "settings.erp_profile.auto_provision:ten_1" })
  })
  it("otherwise the first financial fact that created the ledger", async () => {
    expect(await ledgerEntitlement(container({ first: { source_id: "order_01ABC" } }), tenant())).toEqual({ basis: "first_activity", reference: "order_01ABC" })
  })
  it("nothing to name: null (no start is sent); references are trimmed to ERP's limits", async () => {
    expect(await ledgerEntitlement(container({}), tenant())).toBeNull()
    const long = await ledgerEntitlement(container({ first: { source_id: "x".repeat(200) + "\n" } }), tenant())
    expect(long!.reference).toHaveLength(120)
    expect(long!.reference).not.toMatch(/[\u0000-\u001f]/)
  })
  it("an approved dedicated database is an enterprise entitlement and wins over every other basis", async () => {
    const e = await ledgerEntitlement(container({ account: { id: "bacc_1", status: "active", plan_code: "pro", currency_code: "bhd" } }), tenant({ erp_profile: { auto_provision: true, dedicated_database_ref: "ent-1" } }))
    expect(e).toEqual({ basis: "enterprise", reference: "ent-1" })
  })
  it("an opt-in without a dedicated database reference never claims enterprise", async () => {
    expect(await ledgerEntitlement(container({}), tenant({ erp_profile: { auto_provision: true } }))).toMatchObject({ basis: "opt_in" })
  })
})
