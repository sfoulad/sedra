import { numeralsOfTenant, withNumerals } from "../numerals"

describe("numerals", () => {
  it("defaults to Western; arab only when set to arab", () => {
    expect(numeralsOfTenant(null)).toBe("latin")
    expect(numeralsOfTenant({})).toBe("latin")
    expect(numeralsOfTenant({ settings: { numerals: "latin" } })).toBe("latin")
    expect(numeralsOfTenant({ settings: { numerals: "ARAB" } })).toBe("latin")
    expect(numeralsOfTenant({ settings: { numerals: "arab" } })).toBe("arab")
    expect(numeralsOfTenant({ settings: JSON.stringify({ numerals: "arab" }) })).toBe("arab")
    expect(numeralsOfTenant({ settings: "not json" })).toBe("latin")
  })
  it("converts digits only for arab and keeps the ASCII decimal point", () => {
    expect(withNumerals("12.500")).toBe("12.500")
    expect(withNumerals("12.500", "latin")).toBe("12.500")
    expect(withNumerals("12.500", "arab")).toBe("١٢.٥٠٠")
  })
})
