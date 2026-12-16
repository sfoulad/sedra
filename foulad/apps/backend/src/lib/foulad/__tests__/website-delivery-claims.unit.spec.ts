import { deliveryFeature, pickupFeature } from "../website-claims"

describe("generated website delivery claims are truthful", () => {
  it("an option without a price is never advertised as free", () => {
    const f = deliveryFeature([{ amount: null }], "bhd")
    expect(f.text.en).toBe("Delivery to your address")
    expect(f.text.en).not.toMatch(/free/i)
    expect(f.text.ar).not.toContain("مجاني")
  })
  it("Arabic delivery price is Western by default, Arabic-Indic only for numerals arab", () => {
    expect(deliveryFeature([{ amount: 1.5 }], "bhd").text.ar).toBe("التوصيل ابتداءً من 1.500 BHD")
    expect(deliveryFeature([{ amount: 1.5 }], "bhd", "arab").text.ar).toBe("التوصيل ابتداءً من ١.٥٠٠ BHD")
    expect(deliveryFeature([{ amount: 1.5 }], "bhd", "arab").text.en).toBe("Delivery from 1.500 BHD")
  })
  it("unpriced options are ignored when a priced one exists", () => {
    expect(deliveryFeature([{ amount: null }, { amount: 1.5 }], "bhd").text.en).toBe("Delivery from 1.500 BHD")
  })
  it("free only when every priced option is 0", () => {
    expect(deliveryFeature([{ amount: 0 }, { amount: null }], "bhd").text.en).toBe("Free delivery")
    expect(deliveryFeature([{ amount: 0 }, { amount: 2 }], "bhd").text.en).toBe("Free delivery option available")
  })
  it("uses the lowest price and the currency's decimals", () => {
    const f = deliveryFeature([{ amount: 3 }, { amount: 1 }], "usd")
    expect(f.text).toEqual({ en: "Delivery from 1.00 USD", ar: "التوصيل ابتداءً من 1.00 USD" })
  })
  it("the Arabic pickup text never shows the English name", () => {
    expect(pickupFeature({ name: "Seef pickup", pickup: { name: "Seef Mall" } }).text).toEqual({ en: "Seef Mall", ar: "استلام من المتجر" })
    expect(pickupFeature({ name: "Seef pickup", name_ar: "استلام السيف" }).text.ar).toBe("استلام السيف")
  })
})
