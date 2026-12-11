import { PAYMENT_TERMS, reconcileCustomerKinds, businessComplete, classificationView, cleanProfile, isValidVat, kindCondition, shopperSuggestion, sortOf } from "../customer-business"
import { buildBusinessPartyEvent, buildInvoicedEvent, erpContractViolation } from "../erp/events"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { sampleOrder } from "./erp-samples"

jest.mock("../admin-audit", () => ({ audit: jest.fn(async () => undefined) }))

const mgr = { id: "u1", type: "user", platformAdmin: false, memberships: { t1: "manager" } } as any
const viewer = { id: "u2", type: "user", platformAdmin: false, memberships: { t1: "viewer" } } as any

describe("Bahrain VAT and business profile validation", () => {
  it("accepts 15 digits with spaces or hyphens and refuses everything else", () => {
    expect(isValidVat("200 000 000 000 003")).toBe(true)
    expect(isValidVat("200-000000-000003")).toBe(true)
    expect(isValidVat("12345678")).toBe(false)
    expect(isValidVat("20000000000000A")).toBe(false)
    expect(() => cleanProfile({ vat_number: "123" })).toThrow(/15 digits/)
  })
  it("normalises the VAT number and keeps only supplied fields", () => {
    expect(cleanProfile({ company_name: "  Acme WLL ", vat_number: "200 000 000 000 003", payment_terms: "net_30" })).toEqual({ company_name: "Acme WLL", vat_number: "200000000000003", payment_terms: "net_30" })
    expect(cleanProfile({ vat_number: "" })).toEqual({ vat_number: null })
    expect(PAYMENT_TERMS).toContain("due_on_receipt")
  })
})

describe("classification filters", () => {
  it("business means business and both, retail means retail and both, a missing row is retail", () => {
    expect(kindCondition("business")).toBe("coalesce(r.customer_kind, 'retail') in ('business','both')")
    expect(kindCondition("retail")).toBe("coalesce(r.customer_kind, 'retail') in ('retail','both')")
    expect(kindCondition("all")).toBeNull()
    expect(kindCondition(undefined)).toBeNull()
    expect(kindCondition("business_only")).toContain("= 'business'")
    expect(() => kindCondition("vip")).toThrow(/Unknown kind/)
  })
  it("sort accepts the declared values only", () => {
    expect(sortOf(undefined)).toBe("activity")
    expect(sortOf("company")).toBe("company")
    expect(() => sortOf("spent; drop table")).toThrow(/Unknown sort/)
  })
})

describe("shopper company data is only an unverified suggestion", () => {
  it("is labelled unverified and never becomes the classification", () => {
    const s = shopperSuggestion({ company_name: "Acme", metadata: { vat_number: "200000000000003" } })
    expect(s).toEqual({ company_name: "Acme", vat_number: "200000000000003", source: "shopper", verified: false })
    expect(shopperSuggestion({ company_name: "", metadata: {} })).toBeNull()
    expect(classificationView(null).kind).toBe("retail")
    expect(classificationView(null).business).toBeNull()
  })
  it("business details: VAT and address only for managers; completeness names what is missing", () => {
    const rel = { customer_kind: "business", company_name: "Acme", vat_number: "200000000000003", billing_address: { line1: "Road 1", city: "Manama" }, payment_terms: "net_30" }
    expect(classificationView(rel, mgr, "t1").business?.vat_number).toBe("200000000000003")
    expect(classificationView(rel, viewer, "t1").business?.vat_number).toBeNull()
    expect(classificationView(rel, mgr, "t1").business?.payment_terms_days).toBe(30)
    expect(businessComplete({ company_name: "Acme" }).missing).toEqual(["billing_address"])
  })
})

describe("books: a company party never replaces the personal one", () => {
  it("builds a separate company party from the merchant profile only", () => {
    const r: any = buildBusinessPartyEvent("cus_1", { company_name: "Acme WLL", vat_number: "200000000000003", billing_address: { line1: "Road 1", city: "Manama" } }, 1)
    expect(r.ok).toBe(true)
    expect(r.event).toMatchObject({ customer_id: "cus_1:biz", customer_type: "company", name_en: "Acme WLL", vat_number: "200000000000003" })
    expect(r.event.event_id).toBe("cus_cus_1:biz:v1")
    expect(erpContractViolation({ ...r.event, name_ar: undefined })).toBeNull()
    expect((buildBusinessPartyEvent("cus_1", {}, 1) as any).ok).toBe(false)
  })
  it("bills the company only when the order says so and the contract is on", () => {
    const o = { ...sampleOrder(), metadata: { bill_to: "business", bill_to_name: "Acme WLL" } }
    const off: any = buildInvoicedEvent(o, { timeZone: "Asia/Bahrain", vatRegistered: true })
    expect(off.event.customer_id).toBe(sampleOrder().customer_id)
    process.env.SEDRA_ERP_BUSINESS_PARTY = "1"
    try {
      const on: any = buildInvoicedEvent(o, { timeZone: "Asia/Bahrain", vatRegistered: true })
      expect(on.event.customer_id).toBe(`${sampleOrder().customer_id}:biz`)
      expect(on.event.customer_name).toBe("Acme WLL")
      const personal: any = buildInvoicedEvent({ ...sampleOrder(), metadata: {} }, { timeZone: "Asia/Bahrain", vatRegistered: true })
      expect(personal.event.customer_id).toBe(sampleOrder().customer_id)
    } finally { delete process.env.SEDRA_ERP_BUSINESS_PARTY }
  })
})

describe("reconcileCustomerKinds touches only the rows it must", () => {
  const fakeC = (evidence: string[], rels: Record<string, any>, companies: Record<string, string | null>) => {
    const sql: string[] = [], writes: any[] = []
    const svc = { listCustomerRelationships: async (f: any) => (rels[f.customer_id] ? [rels[f.customer_id]] : []), updateCustomerRelationships: async (p: any) => { writes.push({ op: "update", ...p }) }, createCustomerRelationships: async (p: any) => { writes.push({ op: "create", ...p }) } }
    const customer = { listCustomers: async (f: any) => f.id.map((id: string) => ({ id, company_name: companies[id] ?? null })) }
    const pg = { raw: async (q: string) => { sql.push(q); return { rows: evidence.map((customer_id) => ({ customer_id })) } } }
    const c = { resolve: (k: any) => (k === ContainerRegistrationKeys.PG_CONNECTION ? pg : k === Modules.CUSTOMER ? customer : svc) }
    return { c, sql, writes }
  }
  it("selects only untouched retail defaults, matches the company party in either id form, and never rewrites a person's or a business row", async () => {
    const { c, sql, writes } = fakeC(["cus_new", "cus_default", "cus_late"], { cus_default: { id: "r1", kind_source: "default", customer_kind: "retail", company_name: "Kept Co" }, cus_late: { id: "r2", kind_source: "merchant", customer_kind: "retail" } }, { cus_new: "Shopper Co", cus_default: "Shopper Other", cus_late: "Late Co" })
    const r = await reconcileCustomerKinds(c, { type: "user", id: "u1" } as any, "t1", false)
    expect(sql[0]).toMatch(/kind_source = 'default' and coalesce\(r\.customer_kind, 'retail'\) = 'retail'/)
    expect(sql[0]).toMatch(/regexp_replace\(o\.payload->>'customer_id', ':biz\$', ''\) = cu\.id/)
    expect(r).toMatchObject({ proposed_business: 3, applied: 2 })
    expect(writes).toHaveLength(2)
    expect(writes.find((w) => w.customer_id === "cus_new")).toMatchObject({ op: "create", customer_kind: "business", kind_source: "migrated", company_name: "Shopper Co" })
    const upd = writes.find((w) => w.id === "r1")
    expect(upd).toMatchObject({ op: "update", customer_kind: "business", kind_source: "migrated" })
    expect(upd).not.toHaveProperty("company_name")
    expect(writes.some((w) => w.id === "r2")).toBe(false)
  })
  it("a dry run writes nothing", async () => {
    const { c, writes } = fakeC(["cus_new"], {}, { cus_new: "X" })
    expect(await reconcileCustomerKinds(c, { type: "user", id: "u1" } as any, "t1", true)).toMatchObject({ proposed_business: 1, applied: 0 })
    expect(writes).toEqual([])
  })
})
