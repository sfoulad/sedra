import { NEVER_RELEASABLE_REASONS, RELEASE_ALLOWLIST_ENV, RELEASE_CATALOGUE, bookingReleaseEnabled, parseReleaseAllowlist, releaseAllowlistActive } from "../erp/release-allowlist"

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
    expect(Object.keys(RELEASE_CATALOGUE).sort()).toEqual(["erp_booking_unconfirmed", "erp_not_deployed", "erp_procurement_unconfirmed"])
  })
  it("ignores prototype keys", () => {
    expect(parse("__proto__:order.invoiced;constructor:x").allow).toEqual({})
  })

  it("reasons that are never releasable stay out of the catalogue and out of any parsed allowlist", () => {
    for (const r of NEVER_RELEASABLE_REASONS) {
      expect(Object.keys(RELEASE_CATALOGUE)).not.toContain(r)
      expect(parse(`${r}:order.invoiced|purchase_order.created`).allow).toEqual({})
    }
  })
  it("the procurement catalogue is the five purchase_order types and the linked bill, nothing else", () => {
    expect([...RELEASE_CATALOGUE.erp_procurement_unconfirmed].sort()).toEqual(["purchase.invoiced", "purchase_order.cancelled", "purchase_order.create", "purchase_order.opened", "purchase_order.received", "purchase_order.updated"])
    expect(parse("erp_procurement_unconfirmed:purchase_order.create|order.invoiced|purchase.paid").allow).toEqual({ erp_procurement_unconfirmed: ["purchase_order.create"] })
  })
  it("the booking flag is fail-closed", () => {
    expect(bookingReleaseEnabled({})).toBe(false)
    expect(bookingReleaseEnabled({ SEDRA_ERP_BOOKING_RELEASE: "0" })).toBe(false)
    expect(bookingReleaseEnabled({ SEDRA_ERP_BOOKING_RELEASE: "On" })).toBe(true)
  })
})
