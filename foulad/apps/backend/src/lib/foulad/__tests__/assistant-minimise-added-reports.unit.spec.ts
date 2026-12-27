import { NO_PLANS } from "./plan-fakes"
const report = jest.fn()
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../erp/finance-reports", () => ({ ...jest.requireActual("../erp/finance-reports"), runFinanceReport: (...a: any[]) => report(...a) }))
import "../capabilities"
import { invoke } from "../pipeline"
import { ALL_SCOPES, type Actor, type Scope } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

const SECRET = ["Fatima Ali", "فاطمة علي", "200000000000002", "f@example.com", "+97333000000", "Road 1, Manama", "Transfer from Fatima"]

const container = () => {
  const gov = { createAuditLogs: async () => ({ id: "aud_1" }), listIdempotencyRecords: async () => [], createIdempotencyRecords: async () => ({}) }
  const tenants = { listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings: {}, mode: "single" }], retrieveTenant: async () => ({ id: "ten_a", settings: {} }), listPlans: NO_PLANS.listPlans }
  return { resolve: (k: string) => (k === AGENT_GOVERNANCE_MODULE ? gov : k === TENANT_MODULE ? tenants : k === "logger" ? console : { ...NO_PLANS, listBusinessModules: async () => [], listTenantModules: async () => [] }) } as any
}

const actor = (type: string, role: string, scopes: Scope[] | "*", n: number): Actor => ({ type: type as any, id: `${type}_${role}_${n}`, scopes, platformAdmin: false, memberships: { ten_a: role as any } })
let n = 0
const run = (a: Actor, input: Record<string, unknown> = { report: "receivables" }) => invoke(container(), a, { capability: "finance.erp_report", tenant: "ten_a", input }, { channel: a.type === "user" ? "app" : "mcp" })

/** The master-data and purchasing reports, in the shape the ledger sends them. */
describe("added ledger reports", () => {
  const data: Record<string, any> = {
    customers: { customers: [{ customer_id: "cus_1", name: SECRET[0], name_ar: SECRET[1], vat_number: SECRET[2], tax_registration_number: SECRET[2], customer_type: "company" }], count: 1 },
    suppliers: { suppliers: [{ supplier_id: "sup_1", name: SECRET[0], name_ar: SECRET[1], vat_number: SECRET[2], commercial_registration: SECRET[2], billing_address: { address_line1: SECRET[5] }, email: SECRET[3], phone: SECRET[4] }], count: 1 },
    expenses: { rows: [{ supplier: { id: "sup_1", name: SECRET[0] }, description: SECRET[6], reference: { supplier_invoice_no: "B-9", payment_ref: SECRET[6] }, expense_account: { id: "6100", name: "Rent" } }] },
    bank_match_suggestions: { transactions: [{ description: SECRET[6], reference: SECRET[6], candidates: [{ party: SECRET[0], amount: "1.000" }] }] },
    supplier_advances: { advances: [{ supplier: SECRET[0], supplier_id: "sup_1", reference: SECRET[6] }] },
  }

  it.each(Object.keys(data))("%s carries no party identity for an assistant, through the capability", async (name) => {
    report.mockImplementation(async () => ({ available: true, report: name, data: data[name] }))
    const input = name === "expenses" ? { report: name, from: "2026-01-01", to: "2026-01-31" } : { report: name }
    for (const role of ["manager", "owner"]) {
      const r = await run(actor("api_client", role, ["reports:read"], ++n), input)
      expect(r.error).toBeUndefined()
      for (const s of SECRET) expect(JSON.stringify(r.data)).not.toContain(s)
    }
    expect((await run(actor("user", "owner", "*", ++n), input)).data).toEqual({ available: true, report: name, data: data[name] })
  })

  it("an assistant cannot search customers or suppliers by name or VAT number", async () => {
    report.mockClear()
    for (const name of ["customers", "suppliers"]) for (const q of [SECRET[0], SECRET[2]]) {
      expect((await run(actor("api_client", "owner", "*", ++n), { report: name, q })).ok).toBe(false)
    }
    expect(report).not.toHaveBeenCalled()
  })
})
