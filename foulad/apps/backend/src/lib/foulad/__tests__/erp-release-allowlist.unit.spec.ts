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
    const r = parse("erp_not_deployed;erp_booking_unconfirmed:*;wire_unconfirmed:inventory.adjusted;erp_no_event_for_movement:inventory.adjusted;erp_amount_cancel_unconfirmed:order.cancelled;erp_not_deployed:order.invoiced|inventory.counted")
    expect(r.allow).toEqual({ erp_not_deployed: ["inventory.counted"] })
    expect(r.dropped.length).toBeGreaterThanOrEqual(5)
  })
  it("the catalogue lists no reason whose rows lack the exact event in payload", () => {
    expect(Object.keys(RELEASE_CATALOGUE).sort()).toEqual(["erp_booking_unconfirmed", "erp_credit_note_open", "erp_not_deployed"])
  })
  it("ignores prototype keys", () => {
    expect(parse("__proto__:order.invoiced;constructor:x").allow).toEqual({})
  })
})
