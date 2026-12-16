import { taxPointMismatches } from "../tax-point-guard"

/** Tax point at completion: the cart's tax lines against today's decision. */
const reg = (products: string[], shipping: string[] = []) => ({ products: new Set(products), shipping: new Set(shipping) })

describe("taxPointMismatches", () => {
  it("agreement: nothing to refuse", () => {
    expect(taxPointMismatches({ items: [{ id: "li1", product_id: "p1", taxed: true }, { id: "li2", product_id: "p2", taxed: false }], shipping: [{ id: "sm1", taxed: true }] }, reg(["p1"], ["sm1"]))).toEqual([])
  })
  it("a registration started since pricing: an item and its shipping that carry no tax lines are flagged", () => {
    expect(taxPointMismatches({ items: [{ id: "li1", product_id: "p1", taxed: false }], shipping: [{ id: "sm1", taxed: false }] }, reg(["p1"], ["sm1"]))).toEqual(["item:li1", "shipping:sm1"])
  })
  it("a deregistration reached since pricing: lines still carrying VAT are flagged (the reverse)", () => {
    expect(taxPointMismatches({ items: [{ id: "li1", product_id: "p1", taxed: true }], shipping: [{ id: "sm1", taxed: true }] }, reg([]))).toEqual(["item:li1", "shipping:sm1"])
  })
  it("marketplace: only the line of the business whose registration changed is flagged; custom lines without a product are ignored", () => {
    expect(taxPointMismatches({ items: [{ id: "a", product_id: "p_shop", taxed: false }, { id: "b", product_id: "p_merch", taxed: false }, { id: "c", product_id: null, taxed: false }], shipping: [] }, reg(["p_merch"]))).toEqual(["item:b"])
  })
})
