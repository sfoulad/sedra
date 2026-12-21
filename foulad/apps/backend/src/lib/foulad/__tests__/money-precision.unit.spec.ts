jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { currencyDecimals, hasAtMostCurrencyDecimals, hasAtMostDecimals, refundFitsRemaining } from "../money-precision"
import { decimalsOf } from "../offline-payments"
import { DECIMALS, fixed } from "../gateways/types"
import { getCapability } from "../capabilities"
import { assertFeePrecision } from "../capabilities/delivery"
import { assertExpenseAmount } from "../expenses"

/** D13: three-decimal (BHD) amount validators accept every valid fee and still reject a fourth decimal. */

describe("hasAtMostDecimals", () => {
  it.each([1.005, 4.03, 0.001, 0, 1, 12.5, 999.999, 0.1 + 0.2 - 0.2, 1.1, 2.675, 1000, 8.2, 33.333, 1.015, 4.035])("accepts %p with 3 decimals", (n) => {
    expect(hasAtMostDecimals(n, 3)).toBe(true)
  })

  it.each([1.0005, 0.0005, 0.0015, 4.0301, 1.0001, 0.1234, 999.9995])("rejects %p with 3 decimals", (n) => {
    expect(hasAtMostDecimals(n, 3)).toBe(false)
  })

  it("treats negative values like positive ones (sign is the caller's rule)", () => {
    expect(hasAtMostDecimals(-1.005, 3)).toBe(true)
    expect(hasAtMostDecimals(-4.03, 3)).toBe(true)
    expect(hasAtMostDecimals(-1.0005, 3)).toBe(false)
  })

  it("holds for large amounts where double spacing is wider than the absolute tolerance", () => {
    expect(hasAtMostDecimals(99_999_999.999, 3)).toBe(true)
    expect(hasAtMostDecimals(100_000_000, 3)).toBe(true)
    expect(hasAtMostDecimals(12_345_678.901, 3)).toBe(true)
    expect(hasAtMostDecimals(99_999_999.9995, 3)).toBe(false)
    expect(hasAtMostDecimals(12_345_678.9015, 3)).toBe(false)
  })

  it("honours other precisions (USD 2, whole units 0)", () => {
    expect(hasAtMostDecimals(1.01, 2)).toBe(true)
    expect(hasAtMostDecimals(4.35, 2)).toBe(true)
    expect(hasAtMostDecimals(1.005, 2)).toBe(false)
    expect(hasAtMostDecimals(3, 0)).toBe(true)
    expect(hasAtMostDecimals(3.5, 0)).toBe(false)
  })

  it("rejects non-finite and non-number input", () => {
    expect(hasAtMostDecimals(NaN, 3)).toBe(false)
    expect(hasAtMostDecimals(Infinity, 3)).toBe(false)
    expect(hasAtMostDecimals(-Infinity, 3)).toBe(false)
    expect(hasAtMostDecimals("1.005" as any, 3)).toBe(false)
  })
})

describe("delivery options amount (BHD, 3 decimals)", () => {
  const create = getCapability("delivery.options.create")!
  const update = getCapability("delivery.options.update")!
  const base = { kind: "delivery", name: "Standard" }

  it.each([1.005, 4.03, 0.001, 0, 1, 2.5, 999.999, 1000])("create accepts a fee of %p", (amount) => {
    expect(create.input.safeParse({ ...base, amount }).success).toBe(true)
  })

  it.each([1.00005, 0.00005, -1, -0.001, 1000.001, 1001])("create rejects a fee of %p", (amount) => {
    expect(create.input.safeParse({ ...base, amount }).success).toBe(false)
  })

  it("update uses the same rule", () => {
    expect(update.input.safeParse({ id: "so_1", amount: 1.005 }).success).toBe(true)
    expect(update.input.safeParse({ id: "so_1", amount: 4.03 }).success).toBe(true)
    expect(update.input.safeParse({ id: "so_1", amount: 1.00005 }).success).toBe(false)
  })

  it("defaults to a free option", () => {
    const r: any = create.input.safeParse(base)
    expect(r.success && r.data.amount).toBe(0)
  })
})

describe("expense amount uses the same helper (BHD 3, USD 2)", () => {
  it("accepts 1.005 and 4.03 BHD, rejects 1.0005 BHD and 1.005 USD", () => {
    expect(assertExpenseAmount(1.005, "bhd")).toBe("1.005")
    expect(assertExpenseAmount(4.03, "bhd")).toBe("4.030")
    expect(assertExpenseAmount(0.001, "bhd")).toBe("0.001")
    expect(() => assertExpenseAmount(1.0005, "bhd")).toThrow(/At most 3 decimals/)
    expect(() => assertExpenseAmount(1.005, "usd")).toThrow(/At most 2 decimals/)
    expect(() => assertExpenseAmount(-1.005, "bhd")).toThrow(/more than zero/)
    expect(assertExpenseAmount(99_999_999.999, "bhd")).toBe("99999999.999")
  })
})

describe("currency precision (ISO 4217 minor units), one table", () => {
  it("maps currencies to their decimals, case-insensitively", () => {
    for (const c of ["bhd", "BHD", "kwd", "omr", "jod", "tnd", "lyd", "iqd"]) expect(currencyDecimals(c)).toBe(3)
    for (const c of ["sar", "AED", "qar", "usd", "eur", "gbp", "unknown", ""]) expect(currencyDecimals(c)).toBe(2)
    for (const c of ["jpy", "KRW", "vnd"]) expect(currencyDecimals(c)).toBe(0)
  })

  it("BHD takes 1.005, 4.03, 0.001 and rejects 1.0005; zero is fine, negatives follow the sign-agnostic rule", () => {
    for (const n of [1.005, 4.03, 0.001, 0]) expect(hasAtMostCurrencyDecimals(n, "bhd")).toBe(true)
    expect(hasAtMostCurrencyDecimals(1.0005, "BHD")).toBe(false)
    expect(hasAtMostCurrencyDecimals(-1.005, "bhd")).toBe(true)
    expect(hasAtMostCurrencyDecimals(-0.0005, "bhd")).toBe(false)
  })

  it("two-decimal currencies reject a third decimal", () => {
    for (const c of ["sar", "aed", "qar", "usd"]) {
      expect(hasAtMostCurrencyDecimals(1.01, c)).toBe(true)
      expect(hasAtMostCurrencyDecimals(4.35, c)).toBe(true)
      expect(hasAtMostCurrencyDecimals(1.005, c)).toBe(false)
      expect(hasAtMostCurrencyDecimals(0.001, c)).toBe(false)
    }
  })

  it("the offline-payment and gateway helpers share the table", () => {
    expect(decimalsOf("OMR")).toBe(3)
    expect(DECIMALS("kwd")).toBe(3)
    expect(fixed(1.005, "bhd")).toBe("1.005")
    expect(fixed(12.5, "sar")).toBe("12.50")
  })
})

describe("delivery fee follows the business currency", () => {
  it("BHD takes three decimals, SAR and USD only two, with the same error shape", () => {
    expect(() => assertFeePrecision(1.005, "bhd")).not.toThrow()
    expect(() => assertFeePrecision(4.03, "bhd")).not.toThrow()
    expect(() => assertFeePrecision(0, "sar")).not.toThrow()
    expect(() => assertFeePrecision(undefined, "sar")).not.toThrow()
    expect(() => assertFeePrecision(4.03, "sar")).not.toThrow()
    expect(() => assertFeePrecision(1.0005, "bhd")).toThrow(/At most 3 decimals/)
    expect(() => assertFeePrecision(1.005, "sar")).toThrow(/At most 2 decimals/)
    expect(() => assertFeePrecision(0.001, "usd")).toThrow(/At most 2 decimals/)
  })
})

describe("refundFitsRemaining (exact refund guard)", () => {
  it("allows up to the captured amount minus what was refunded, exactly", () => {
    expect(refundFitsRemaining(9.95, 9.95, 0, "bhd")).toBe(true)
    expect(refundFitsRemaining(0.5, 9.95, 9.45, "bhd")).toBe(true)
  })
  it("refuses a sub-rounding overrun that Medusa's own guard lets through", () => {
    expect(refundFitsRemaining(0.001, 9.95, 9.95, "bhd")).toBe(false)
    expect(refundFitsRemaining(0.51, 9.95, 9.45, "bhd")).toBe(false)
  })
  it("uses the currency's decimals (2 for USD, 3 for BHD)", () => {
    expect(refundFitsRemaining(0.01, 10, 10, "usd")).toBe(false)
    expect(refundFitsRemaining(0.1 + 0.2, 0.3, 0, "usd")).toBe(true)
  })
})
