import { addMoney, compareMoney, isZeroMoney, mulMoney, parseMoney, percentOf, roundMoney, subMoney, sumMoney, toFixedBhd, toFixedExact } from "../finance/money"

const reason = (fn: () => unknown) => { try { fn() } catch (e: any) { return e.toJSON().details.reason } return null }

describe("parseMoney", () => {
  it("normalises to 3 decimals", () => {
    expect(parseMoney("12")).toBe("12.000")
    expect(parseMoney("12.5")).toBe("12.500")
    expect(parseMoney(" 0.105 ")).toBe("0.105")
    expect(parseMoney(12.345)).toBe("12.345")
    expect(parseMoney(0.1)).toBe("0.100")
  })
  it("refuses a 4th decimal instead of rounding (strings and numbers)", () => {
    expect(reason(() => parseMoney("1.0005"))).toBe("too_many_decimals")
    expect(reason(() => parseMoney(1.0005))).toBe("too_many_decimals")
    try { parseMoney("1.0005") } catch (e: any) { expect(e.toJSON().user_message.ar).toBeTruthy() }
  })
  it("honours the currency decimals", () => {
    expect(parseMoney("19.99", { decimals: 2 })).toBe("19.99")
    expect(reason(() => parseMoney("19.999", { decimals: 2 }))).toBe("too_many_decimals")
    expect(parseMoney("5", { decimals: 0 })).toBe("5")
  })
  it("refuses junk, exponents, negatives and zero by default", () => {
    for (const bad of ["", "abc", "1,5", "1e3", "--1", "1.", ".5", null, undefined, {}, NaN, Infinity, 1e21]) expect(reason(() => parseMoney(bad as any))).toBe("invalid_amount")
    expect(reason(() => parseMoney("-1"))).toBe("invalid_amount")
    expect(reason(() => parseMoney("0"))).toBe("invalid_amount")
  })
  it("allows negatives and zero when asked, and enforces max", () => {
    expect(parseMoney("-12.5", { allowNegative: true })).toBe("-12.500")
    expect(parseMoney("0", { allowZero: true })).toBe("0.000")
    expect(reason(() => parseMoney("101", { max: "100" }))).toBe("amount_too_large")
    expect(parseMoney("100", { max: "100" })).toBe("100.000")
  })
})

describe("arithmetic is exact (no float drift)", () => {
  it("adds, subtracts and sums", () => {
    expect(addMoney("0.1", "0.2")).toBe("0.300")
    expect(addMoney("0.105", "0.2")).toBe("0.305")
    expect(subMoney("1", "0.999")).toBe("0.001")
    expect(sumMoney(["0.105", "0.2", "12.345"])).toBe("12.650")
    expect(sumMoney([])).toBe("0.000")
  })
  it("multiplies and rounds half away from zero", () => {
    expect(mulMoney("1.005", "3")).toBe("3.015")
    expect(mulMoney("0.0005", "1")).toBe("0.001")
    expect(mulMoney("-0.0005", "1")).toBe("-0.001")
    expect(mulMoney("10.000", "0.5")).toBe("5.000")
    expect(mulMoney("3.333", "3")).toBe("9.999")
  })
  it("takes a percentage per call (10% VAT, rounded per line)", () => {
    expect(percentOf("100.000", "10")).toBe("10.000")
    expect(percentOf("12.345", "10")).toBe("1.235") // 1.2345 rounds up
    expect(percentOf("0.005", "10")).toBe("0.001") // 0.0005 rounds up
    expect(percentOf("-12.345", "10")).toBe("-1.235")
    // per-line rounding differs from rounding the total: the invoice sums rounded lines
    expect(sumMoney([percentOf("0.015", "10"), percentOf("0.015", "10")])).toBe("0.004")
    expect(percentOf("0.030", "10")).toBe("0.003")
  })
  it("rounds explicitly", () => {
    expect(roundMoney("1.2345")).toBe("1.235")
    expect(roundMoney("1.2344")).toBe("1.234")
    expect(roundMoney("1.5", 0)).toBe("2")
  })
})

describe("toFixedBhd / toFixedExact", () => {
  it("fixes values that fit and refuses ones that would need rounding", () => {
    expect(toFixedBhd("5")).toBe("5.000")
    expect(toFixedBhd(0.25)).toBe("0.250")
    expect(toFixedBhd("1.2300")).toBe("1.230")
    expect(reason(() => toFixedBhd("1.2345"))).toBe("too_many_decimals")
    expect(toFixedExact("1.5", 1)).toBe("1.5")
  })
})

describe("comparison", () => {
  it("compares exactly", () => {
    expect(compareMoney("0.1", "0.100")).toBe(0)
    expect(compareMoney("0.001", "0.002")).toBe(-1)
    expect(compareMoney("10", "9.999")).toBe(1)
    expect(isZeroMoney("0.000")).toBe(true)
    expect(isZeroMoney("0.001")).toBe(false)
  })
})
