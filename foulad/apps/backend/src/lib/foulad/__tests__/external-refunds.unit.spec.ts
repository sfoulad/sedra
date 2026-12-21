import { verifyWithGateway } from "../external-refunds"

const lookup = async () => ({ creds: {}, mode: "sandbox" })

describe("external refund verification at the provider (read only)", () => {
  it("is verified only when the provider reports the same refund amount as refunded", async () => {
    const gw = { fetchRefund: jest.fn(async () => ({ status: "refunded", amount: 4 })) }
    expect((await verifyWithGateway(gw, lookup, "chg_1", "rf_1", 4)).result).toBe("verified")
    expect(gw.fetchRefund).toHaveBeenCalledWith({}, "sandbox", "chg_1", "rf_1")
  })
  it("is a mismatch when the provider reports another amount or a failed refund", async () => {
    expect((await verifyWithGateway({ fetchRefund: async () => ({ status: "refunded", amount: 3 }) }, lookup, "c", "r", 4)).result).toBe("mismatch")
    expect((await verifyWithGateway({ fetchRefund: async () => ({ status: "failed" }) }, lookup, "c", "r", 4)).result).toBe("mismatch")
  })
  it("stays unverifiable (pending reconciliation) without a lookup, on provider errors and unknown status", async () => {
    expect((await verifyWithGateway({}, lookup, "c", "r", 4)).result).toBe("unverifiable")
    expect((await verifyWithGateway({ fetchRefund: async () => { throw new Error("timeout") } }, lookup, "c", "r", 4)).result).toBe("unverifiable")
    expect((await verifyWithGateway({ fetchRefund: async () => ({ status: "pending", amount: 4 }) }, lookup, "c", "r", 4)).result).toBe("unverifiable")
    expect((await verifyWithGateway({ fetchRefund: async () => ({ status: "refunded" }) }, lookup, "c", "r", 4)).result).toBe("unverifiable")
  })
  it("does not trust an account of another business", async () => {
    const gw = { fetchRefund: jest.fn() }
    expect((await verifyWithGateway(gw, async () => { throw new Error("account_not_in_business") }, "c", "r", 4)).result).toBe("unverifiable")
    expect(gw.fetchRefund).not.toHaveBeenCalled()
  })
  it("a refund the provider reports in another currency is a mismatch", async () => {
    const gw = { fetchRefund: async () => ({ status: "refunded", amount: 4, currency: "USD" }) }
    expect((await verifyWithGateway(gw, lookup, "c", "r", 4, "BHD")).result).toBe("mismatch")
    expect((await verifyWithGateway(gw, lookup, "c", "r", 4, "usd")).result).toBe("verified")
  })
})
