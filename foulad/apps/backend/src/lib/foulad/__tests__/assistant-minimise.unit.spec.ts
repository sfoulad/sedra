import { NO_PLANS } from "./plan-fakes"
const report = jest.fn()
const record = jest.fn()
jest.mock("../customers", () => ({ ...jest.requireActual("../customers"), businessCustomer: (...a: any[]) => record(...a), businessCustomers: (...a: any[]) => record(...a) }))
jest.mock("../customer-business", () => ({ ...jest.requireActual("../customer-business"), saveClassification: (...a: any[]) => record(...a), createBusinessCustomer: (...a: any[]) => record(...a) }))
jest.mock("../customer-record-guard", () => ({ assertRecordWritable: async () => {} }))
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../erp/finance-reports", () => ({ ...jest.requireActual("../erp/finance-reports"), runFinanceReport: (...a: any[]) => report(...a) }))
import "../capabilities"
import { invoke } from "../pipeline"
import { minimiseForAssistant } from "../assistant-minimise"
import { specialistActor } from "../workforce/engine"
import supplierBillsDue from "../workforce/skills/finance-supplier-bills-due"
import { ALL_SCOPES, type Actor, type Scope } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

/**
 * Field-level minimisation of finance, approval and Helpdesk results (assistant-minimise.ts): enforced by the pipeline
 * for every role and every connection permission, never for a signed-in person.
 */
const SECRET = ["Fatima Ali", "فاطمة علي", "200000000000002", "f@example.com", "+97333000000", "Road 1, Manama", "Transfer from Fatima"]
const ledger = () => ({
  available: true, report: "receivables", currency: "BHD",
  data: {
    customers: [{ customer_id: "cus_1", name: SECRET[0], name_ar: SECRET[1], vat_number: SECRET[2], tax_registration_number: SECRET[2], version: 1 }],
    suppliers: [{ supplier_id: "sup_1", supplier: SECRET[0], email: SECRET[3], phone: SECRET[4], billing_address: { address_line1: SECRET[5] } }],
    rows: [{ invoice: "SINV-1", customer: SECRET[0], party: SECRET[0], description: SECRET[6], outstanding: "12.500" }],
    expense_account: { id: "6100", name: "Rent" },
  },
})

const container = () => {
  const gov = { createAuditLogs: async () => ({ id: "aud_1" }), listIdempotencyRecords: async () => [], createIdempotencyRecords: async () => ({}) }
  const tenants = { listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings: {}, mode: "single" }], retrieveTenant: async () => ({ id: "ten_a", settings: {} }), listPlans: NO_PLANS.listPlans }
  return { resolve: (k: string) => (k === AGENT_GOVERNANCE_MODULE ? gov : k === TENANT_MODULE ? tenants : k === "logger" ? console : { ...NO_PLANS, listBusinessModules: async () => [{ module_id: "commerce.physical", status: "enabled" }], listTenantModules: async () => [] }) } as any
}

const actor = (type: string, role: string, scopes: Scope[] | "*", n: number): Actor => ({ type: type as any, id: `${type}_${role}_${n}`, scopes, platformAdmin: false, memberships: { ten_a: role as any } })
let n = 0
const run = (a: Actor, input: Record<string, unknown> = { report: "receivables" }) => invoke(container(), a, { capability: "finance.erp_report", tenant: "ten_a", input }, { channel: a.type === "user" ? "app" : "mcp" })

beforeEach(() => report.mockImplementation(async () => ledger()))

const PERMISSIONS: Array<[string, Scope[] | "*"]> = [["reports:read only", ["reports:read"]], ["reports and customers", ["reports:read", "customers:read"]], ["every scope", ALL_SCOPES as unknown as Scope[]], ["wildcard", "*"]]

describe("assistants never receive party identity, whatever the role or connection permission", () => {
  for (const role of ["manager", "owner"]) {
    it.each(PERMISSIONS)(`${role}, %s`, async (_label, scopes) => {
      const r = await run(actor("api_client", role, scopes, ++n))
      expect(r.ok).toBe(true)
      const out = JSON.stringify(r.data)
      for (const s of SECRET) expect(out).not.toContain(s)
      // Ids, amounts and the business's own account names stay usable.
      for (const kept of ["cus_1", "sup_1", "SINV-1", "12.500", "Rent"]) expect(out).toContain(kept)
    })
  }

  it("viewers and operators are refused the report altogether", async () => {
    for (const role of ["viewer", "operator"]) {
      const r = await run(actor("api_client", role, "*", ++n))
      expect(r.error?.code).toBe("tenant_forbidden")
    }
    expect((await run(actor("api_client", "owner", ["customers:read"], ++n))).error?.code).toBe("forbidden")
  })

  it("Sedra AI and workflow actors are treated as assistants", () => {
    for (const type of ["sedra_ai", "workflow", "device", "system"]) expect(JSON.stringify(minimiseForAssistant("finance.erp_report", { type }, ledger()))).not.toContain(SECRET[0])
  })

  it("a signed-in person sees the report unchanged", async () => {
    const r = await run(actor("user", "owner", "*", ++n))
    expect(r.data).toEqual(ledger())
  })

  it("a name search is refused for assistants before the ledger is asked", async () => {
    report.mockClear()
    const r = await run(actor("api_client", "owner", "*", ++n), { report: "receivables", q: "Fatima" })
    expect(r.ok).toBe(false)
    expect(report).not.toHaveBeenCalled()
  })

  it("closed VAT periods keep their filing reference", () => {
    const d = { report: "closed_periods", data: { periods: [{ reference: "VAT-2026-Q3" }] } }
    expect(minimiseForAssistant("finance.erp_report", { type: "api_client" }, d)).toEqual(d)
  })

  it("an asset register keeps asset names", () => {
    const d = { report: "fixed_assets", data: { rows: [{ name: "Espresso machine" }] } }
    expect(minimiseForAssistant("finance.erp_report", { type: "api_client" }, d)).toEqual(d)
  })
})

describe("other finance, approval and Helpdesk results", () => {
  const ai = { type: "api_client" }
  const s = (cap: string, d: unknown) => JSON.stringify(minimiseForAssistant(cap, ai, d))

  it("invoices, quotations, expenses, suppliers, bank lines and payment records", () => {
    const cases: Array<[string, unknown]> = [
      ["finance.invoices.list", { items: [{ id: "inv_1", customer_name: SECRET[0] }] }],
      ["finance.quotations.get", { quotation: { customer: { customer_id: "cus_1", name: SECRET[0] }, notes: SECRET[6], lines: [{ description: "Oak desk" }] } }],
      ["finance.expenses.get", { supplier: SECRET[0], supplier_vat_number: SECRET[2], history: [{ changes: { supplier: { from: null, to: SECRET[0] } } }], created_by: { id: "u1", name: "Staff Member" } }],
      ["finance.purchases.suppliers", { suppliers: [{ supplier_id: "s1", name: SECRET[0], name_ar: SECRET[1], vat_number: SECRET[2], email: SECRET[3], phone: SECRET[4], billing_address: SECRET[5] }] }],
      ["finance.bank.statement_lines", { lines: [{ description: SECRET[6], reference: SECRET[6] }] }],
      ["payments.records.list", { records: [{ note: SECRET[6], reference: "BEN-1", reversed: { reason: SECRET[6] } }] }],
      ["finance.installments.outstanding", { instalments: [{ customer: SECRET[0] }] }],
      ["approvals.list", [{ capability: "finance.purchases.suppliers.upsert", preview: { name_en: "Fatima Ali", vat_number: SECRET[2], email: SECRET[3], phone: SECRET[4] } }]],
    ]
    for (const [cap, data] of cases) for (const secret of SECRET) expect([cap, s(cap, data)]).not.toEqual([cap, expect.stringContaining(secret)])
    expect(s("finance.quotations.get", cases[1][1])).toContain("Oak desk")
    expect(s("finance.expenses.get", cases[2][1])).toContain("Staff Member")
  })

  it("Helpdesk hides the customer's identity and keeps the message and team names", () => {
    const out = s("support.conversations.get", {
      parties: [{ type: "customer", id: "cus_1", display_name: SECRET[0], username: "fatima" }, { type: "business", display_name: "Shop" }],
      messages: [{ sender: { party: "customer", type: "user", display_name: SECRET[0] }, text: "Where is my order?" }],
    })
    expect(out).not.toContain(SECRET[0])
    expect(out).not.toContain("fatima")
    expect(out).toContain("Shop")
    expect(out).toContain("Where is my order?")
  })
})

/** A customer record as the handlers build it: company identity under `business`, and the merchant's note. */
const COMPANY = ["Gulf Trading WLL", "CR-55501-1", "220000000000003", "Building 9, Seef", "Pays late, call the owner"]
const profile = () => ({ company_name: COMPANY[0], cr_number: COMPANY[1], vat_number: COMPANY[2], billing_address: { line1: COMPANY[3], city: "Manama" }, payment_terms: "net_30" })
const customerRecord = () => ({
  customer: { id: "cus_1", first_name: "Fatima", last_name: "Ali" },
  classification: { kind: "business", business: profile() },
  business_suggestion: { company_name: COMPANY[0], vat_number: COMPANY[2], source: "shopper" },
  relationship: { status: "active", notes: COMPANY[4] },
  customers: [{ id: "cus_1", kind: "business", business: profile(), business_suggestion: { company_name: COMPANY[0], vat_number: COMPANY[2] } }],
})

describe("customer records through the pipeline", () => {
  const CALLS: Array<[string, Record<string, unknown>]> = [
    ["customers.get", { customer_id: "cus_1" }],
    ["customers.search", { kind: "business" }],
    ["customers.list", { kind: "business" }],
    ["customers.kind.set", { customer_id: "cus_1", kind: "business" }],
    ["customers.business.create", { business: { company_name: "New Co", cr_number: "12345-1" }, kind: "business" }],
  ]
  const call = (a: Actor, capability: string, input: Record<string, unknown>) =>
    invoke(container(), a, { capability, tenant: "ten_a", input, idempotency_key: `k_${++n}_abcdefgh` }, { channel: a.type === "user" ? "app" : "mcp" })
  beforeEach(() => record.mockImplementation(async () => customerRecord()))

  it.each(CALLS)("%s gives an assistant no company identity or note, in any role", async (capability, input) => {
    let answered = 0
    for (const role of ["viewer", "operator", "manager", "owner"]) {
      const r = await call(actor("api_client", role, "*", ++n), capability, input)
      for (const s of COMPANY) expect(JSON.stringify(r)).not.toContain(s)
      if (!r.ok) continue
      answered++
      expect(JSON.stringify(r.data)).toContain("cus_1")
    }
    expect(answered).toBeGreaterThan(0)
  })

  it.each(CALLS.slice(0, 2))("%s is unchanged for a person", async (capability, input) => {
    const r = await call(actor("user", "owner", "*", ++n), capability, input)
    expect(JSON.stringify(r.data)).toContain(COMPANY[0])
    expect(JSON.stringify(r.data)).toContain(COMPANY[2])
  })
})

describe("the workforce writes for people, so it keeps names", () => {
  const payables = () => ({ available: true, report: "payables", currency: "BHD", data: { invoices: [{ invoice: "PINV-1", supplier: "Gulf Paper", outstanding: "20.000", due_date: "2026-01-01" }] } })

  it("finance.supplier_bills_due names the supplier in its task", async () => {
    report.mockImplementation(async () => payables())
    const as = specialistActor("ten_a", supplierBillsDue)
    const tryCall = async (capability: string, input: Record<string, unknown>) =>
      capability === "finance.erp_report" ? invoke(container(), as, { capability, tenant: "ten_a", input }, { channel: "workflow" }) : { ok: true, data: { events: [] } }
    const call = async (capability: string, input: Record<string, unknown>) => {
      const r: any = await tryCall(capability, input)
      if (!r.ok) throw new Error(r.error?.message)
      return r.data
    }
    const out = await supplierBillsDue.evaluate!({ now: new Date("2026-02-01T00:00:00Z"), params: { due_within_days: 7 }, call, tryCall } as any)
    const text = JSON.stringify(out.breaches)
    expect(text).toContain("Gulf Paper")
    expect(text).not.toContain("null:")
    expect(text).not.toContain("Pay null")
  })

  it("only Sedra's own specialists are exempt, not any system actor", () => {
    const d = { data: { rows: [{ supplier: "Gulf Paper" }] } }
    expect(minimiseForAssistant("finance.erp_report", { type: "system", id: "sedra_ai" }, d).data.rows[0].supplier).toBeNull()
    expect(minimiseForAssistant("finance.erp_report", { type: "system", id: "sedra_workforce:ten_a:finance" }, d)).toEqual(d)
  })
})

describe("approval previews read by an assistant", () => {
  const listed = (capability: string, preview: unknown) => JSON.stringify(minimiseForAssistant("approvals.list", { type: "api_client" }, [{ capability, preview }]))
  const event = { supplier_id: "sup_1", supplier_name: "Gulf Paper", bill_no: "B-9", lines: [{ sku: "A1", qty: "1" }] }

  it.each(["finance.purchases.invoice", "finance.purchases.pay", "finance.purchases.advance", "finance.purchases.return", "finance.purchase_orders.create", "finance.purchase_orders.update"])("%s", (capability) => {
    const out = listed(capability, { would_enqueue: { type: "x", event } })
    expect(out).not.toContain("Gulf Paper")
    expect(out).toContain("sup_1")
  })

  it("a proposed business customer and party keys inside array rows", () => {
    expect(listed("customers.business.create", { will_create_business_customer: "Gulf Paper" })).not.toContain("Gulf Paper")
    expect(listed("orders.create", { bill_to: "business", bill_to_name: "Gulf Paper", items: [{ name: "Chair" }] })).toContain('"bill_to":"business"')
    const rows = { report: "general_ledger", data: { rows: [{ against: "Gulf Paper", title: "Gulf Paper", bill_to: "Gulf Paper", cr_number: "CR-55501-1", nested: [[{ supplier: "Gulf Paper" }]] }] } }
    const out = JSON.stringify(minimiseForAssistant("finance.erp_report", { type: "api_client" }, rows))
    expect(out).not.toContain("Gulf Paper")
    expect(out).not.toContain("CR-55501-1")
  })
})

describe("supplier names under business-owned lists (item_supplier_prices)", () => {
  const history = [{ date: "2026-01-02", price: "1.000", document: "PINV-1" }]
  const shapes: Array<[string, unknown]> = [
    ["as the ledger sends it", { items: [{ sku: "A1", supplier_id: "sup_1", supplier: "Gulf Paper", history }] }],
    ["on each history row", { items: [{ sku: "A1", supplier_id: "sup_1", history: [{ ...history[0], supplier: "Gulf Paper", supplier_name: "Gulf Paper" }] }] }],
    ["as an object", { items: [{ sku: "A1", supplier_id: "sup_1", history: [{ ...history[0], supplier: { id: "sup_1", name: "Gulf Paper", name_en: "Gulf Paper" } }] }] }],
  ]
  it.each(shapes)("%s", (_label, data) => {
    for (const role of ["api_client", "sedra_ai"]) {
      const out = JSON.stringify(minimiseForAssistant("finance.erp_report", { type: role }, { report: "item_supplier_prices", data }))
      expect(out).not.toContain("Gulf Paper")
      for (const kept of ["A1", "sup_1", "1.000", "PINV-1"]) expect(out).toContain(kept)
    }
  })
})
