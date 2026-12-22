import { RELEASE_ALLOWLIST_ENV, RELEASE_CATALOGUE, parseReleaseAllowlist, releaseAllowlistActive } from "../erp/release-allowlist"

const parse = (v?: string) => parseReleaseAllowlist(v === undefined ? {} : { [RELEASE_ALLOWLIST_ENV]: v })

describe("release allowlist parsing (fail-closed)", () => {
  it("is empty by default", () => {
    expect(parse().allow).toEqual({})
    expect(releaseAllowlistActive({})).toBe(false)
  })
  it("maps each reason to the explicit set of types, inside the code catalogue only", () => {
    const r = parse("erp_not_deployed:inventory.adjusted|payment.refunded;erp_booking_unconfirmed:order.invoiced")
    expect(r.allow).toEqual({ erp_not_deployed: ["inventory.adjusted", "payment.refunded"], erp_booking_unconfirmed: ["order.invoiced"] })
    expect(r.dropped).toEqual([])
  })
  it("drops, never widens: unknown reasons and types, a reason with no types, wildcards, other reasons that exist as holds", () => {
    const r = parse("erp_not_deployed;erp_booking_unconfirmed:*;wire_unconfirmed:inventory.adjusted;erp_no_event_for_movement:inventory.adjusted;erp_amount_cancel_unconfirmed:order.invoiced|payment.refunded;erp_procurement_unconfirmed:purchase_order.created;erp_not_deployed:order.invoiced|inventory.counted")
    expect(r.allow).toEqual({ erp_not_deployed: ["inventory.counted"] })
    expect(r.dropped.length).toBeGreaterThanOrEqual(6)
  })
  it("the catalogue lists no reason whose rows lack the exact event in payload", () => {
    expect(Object.keys(RELEASE_CATALOGUE).sort()).toEqual(["erp_amount_cancel_unconfirmed", "erp_booking_unconfirmed", "erp_not_deployed"])
    expect(RELEASE_CATALOGUE.erp_amount_cancel_unconfirmed).toEqual(["order.cancelled"])
  })
  it("the amount-cancel pair is listed explicitly or not at all (never by naming the reason alone)", () => {
    expect(parse("erp_amount_cancel_unconfirmed:order.cancelled").allow).toEqual({ erp_amount_cancel_unconfirmed: ["order.cancelled"] })
    expect(parse("erp_amount_cancel_unconfirmed").allow).toEqual({})
    expect(parse("erp_amount_cancel_unconfirmed:*").allow).toEqual({})
  })
  it("ignores prototype keys", () => {
    expect(parse("__proto__:order.invoiced;constructor:x").allow).toEqual({})
  })
})
