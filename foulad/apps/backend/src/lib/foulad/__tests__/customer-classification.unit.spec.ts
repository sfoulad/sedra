import { PAYMENT_TERMS, businessComplete, classificationView, cleanProfile, isValidVat, kindCondition, shopperSuggestion, sortOf } from "../customer-business"
import { buildBusinessPartyEvent, buildInvoicedEvent, erpContractViolation } from "../erp/events"
import { sampleOrder } from "./erp-samples"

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
