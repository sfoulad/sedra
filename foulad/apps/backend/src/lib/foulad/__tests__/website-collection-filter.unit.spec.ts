import { z } from "zod"
import { Section } from "../website"

describe("product_collection filter (in stock only)", () => {
  it("accepts filter: in_stock, and sections without it (existing configs are unchanged)", () => {
    expect(Section.safeParse({ type: "product_collection", limit: 8, filter: "in_stock" }).success).toBe(true)
    expect(Section.safeParse({ type: "product_collection", limit: 8 }).success).toBe(true)
    expect(Section.safeParse({ type: "product_collection", limit: 8, filter: "in_stock", category_id: "pcat_01ABC", layout: "carousel" }).success).toBe(true)
  })
  it("rejects unknown filter values and the field on other sections", () => {
    expect(Section.safeParse({ type: "product_collection", filter: "on_sale" }).success).toBe(false)
    expect(Section.safeParse({ type: "category_grid", filter: "in_stock" }).success).toBe(false)
  })
  it("is published in website.schema as an optional enum with a description", () => {
    const js: any = z.toJSONSchema(Section, { target: "draft-2020-12", io: "input" })
    const pc = (js.oneOf ?? js.anyOf).find((x: any) => x.properties?.type?.const === "product_collection")
    expect(pc.properties.filter.enum).toEqual(["in_stock"])
    expect(pc.properties.filter.description).toMatch(/live/)
    expect(pc.required ?? []).not.toContain("filter")
  })
})
