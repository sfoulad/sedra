jest.mock("../scope", () => ({ TenantScope: { productIds: async () => ["prod_mine"] } }))
import { assertIdentifiersUnique, assertNoDuplicateWithinRequest, barcodeInput, eanInput, hasValidGs1CheckDigit, identifiersOf, identifierShape, identifierShapeNullable, splitIdentifiers, upcInput, variantIdentifierView } from "../variant-identifiers"
import { z } from "zod"

describe("GS1 check digits", () => {
  it.each(["4006381333931", "5901234123457", "96385074", "73513537"])("accepts %s", (c) => expect(hasValidGs1CheckDigit(c)).toBe(true))
  it.each(["4006381333932", "5901234123458", "96385075", "12", "abc", ""])("rejects %s", (c) => expect(hasValidGs1CheckDigit(c)).toBe(false))
  it("validates EAN-13, EAN-8 and UPC-A inputs", () => {
    expect(eanInput.safeParse("4006381333931").success).toBe(true)
    expect(eanInput.safeParse("96385074").success).toBe(true)
    expect(eanInput.safeParse("4006381333932").success).toBe(false)
    expect(eanInput.safeParse("400638133393").success).toBe(false) // 12 digits is not an EAN
    expect(upcInput.safeParse("036000291452").success).toBe(true)
    expect(upcInput.safeParse("036000291453").success).toBe(false)
    expect(upcInput.safeParse("96385074").success).toBe(false)
  })
  it("keeps barcode free-form but bounded", () => {
    expect(barcodeInput.safeParse(" SKU-123/A ").data).toBe("SKU-123/A")
    expect(barcodeInput.safeParse("x".repeat(65)).success).toBe(false)
    expect(barcodeInput.safeParse("").success).toBe(false)
    expect(barcodeInput.safeParse("a\nb").success).toBe(false)
  })
})

describe("identifier inputs", () => {
  const obj = z.object(identifierShape).strict()
  const nul = z.object(identifierShapeNullable).strict()
  it("everything is optional, nullable only on update", () => {
    expect(obj.safeParse({}).success).toBe(true)
    expect(obj.safeParse({ barcode: null }).success).toBe(false)
    expect(nul.safeParse({ barcode: null, ean: null, upc: null, weight: null, hs_code: null, origin_country: null }).success).toBe(true)
  })
  it("validates physical data and normalises the origin country", () => {
    expect(obj.safeParse({ weight: -1 }).success).toBe(false)
    expect(obj.safeParse({ length: 1e9 }).success).toBe(false)
    expect(obj.safeParse({ origin_country: "bh" }).data?.origin_country).toBe("BH")
    expect(obj.safeParse({ origin_country: "BHR" }).success).toBe(false)
    expect(obj.safeParse({ hs_code: "0902.10" }).success).toBe(true)
    expect(obj.safeParse({ hs_code: "tea" }).success).toBe(false)
  })
})

describe("splitIdentifiers", () => {
  it("keeps native columns apart and merges metadata without dropping other keys", () => {
    const r = splitIdentifiers({ barcode: "B1", weight: 250, hs_code: null }, { note: "x", ean: "old" })
    expect(r.native).toEqual({ weight: 250, hs_code: null })
    expect(r.metadata).toEqual({ note: "x", ean: "old", barcode: "B1" })
  })
  it("stores a cleared identifier as empty so a merging update really clears it", () => {
    expect(splitIdentifiers({ ean: null }, { ean: "96385074" }).metadata).toEqual({ ean: "" })
    expect(splitIdentifiers({ title: "x" }, {}).metadata).toBeUndefined()
  })
  it("reads metadata first, then the native column, and treats empty as none", () => {
    expect(identifiersOf({ metadata: { barcode: "M" }, barcode: "N" }).barcode).toBe("M")
    expect(identifiersOf({ metadata: { barcode: "" }, barcode: "N" }).barcode).toBe("N")
    expect(identifiersOf({ metadata: { ean: "" } }).ean).toBeNull()
    expect(variantIdentifierView({ weight: "12.5", metadata: {} })).toMatchObject({ barcode: null, weight: 12.5, length: null, hs_code: null })
  })
})

describe("duplicates inside one request", () => {
  it("rejects the same code on two variants, any field, case-insensitive", () => {
    expect(() => assertNoDuplicateWithinRequest([{ barcode: "ab-1" }, { barcode: "AB-1" }])).toThrow(expect.objectContaining({ code: "conflict", details: expect.objectContaining({ reason: "barcode_in_use" }) }))
    expect(() => assertNoDuplicateWithinRequest([{ barcode: "96385074" }, { ean: "96385074" }])).toThrow()
  })
  it("allows one variant to repeat its own code in two fields", () => {
    expect(() => assertNoDuplicateWithinRequest([{ barcode: "96385074", ean: "96385074" }, { barcode: "other" }])).not.toThrow()
  })
})

describe("holder ids in the conflict", () => {
  const container: any = { resolve: () => ({ raw: async () => ({ rows: [{ id: "variant_x", product_id: "prod_mine", field: "ean" }, { id: "variant_y", product_id: "prod_other_tenant", field: "ean" }] }) }) }
  it("names the holder in the same business, never one of another business", async () => {
    await expect(assertIdentifiersUnique(container, "ten_1", { ean: "96385074" })).rejects.toMatchObject({ code: "conflict", details: { reason: "barcode_in_use", field: "ean", variant_id: "variant_x", product_id: "prod_mine" } })
  })
  it("omits the holder ids for a vendor seat", async () => {
    await expect(assertIdentifiersUnique(container, "ten_1", { ean: "96385074" }, undefined, true)).rejects.toMatchObject({ details: { reason: "barcode_in_use", field: "ean", variant_id: null, product_id: null } })
  })
  it("does not conflict with the variant's own code", async () => {
    await expect(assertIdentifiersUnique(container, "ten_1", { ean: "96385074" }, "variant_x")).resolves.toBeUndefined()
  })
})
