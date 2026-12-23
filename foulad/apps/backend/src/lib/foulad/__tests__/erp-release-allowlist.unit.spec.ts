import { RELEASE_ALLOWLIST_ENV, RELEASE_CATALOGUE, parseReleaseAllowlist, releaseAllowlistActive } from "../erp/release-allowlist"

const parse = (v?: string) => parseReleaseAllowlist(v === undefined ? {} : { [RELEASE_ALLOWLIST_ENV]: v })

describe("release allowlist parsing (fail-closed)", () => {
  it("is empty by default", () => {
    expect(parse().allow).toEqual({})
    expect(releaseAllowlistActive({})).toBe(false)
  })
  it("maps each reason to the explicit set of types, inside the code catalogue only", () => {
    const r = parse("erp_not_deployed:inventory.adjusted|payment.refunded")
    expect(r.allow).toEqual({ erp_not_deployed: ["inventory.adjusted", "payment.refunded"] })
    expect(r.dropped).toEqual([])
  })
  it("drops, never widens: unknown reasons and types, a reason with no types, wildcards, other reasons that exist as holds", () => {
    const r = parse("erp_not_deployed;erp_booking_unconfirmed:*;wire_unconfirmed:inventory.adjusted;erp_no_event_for_movement:inventory.adjusted;erp_amount_cancel_unconfirmed:order.invoiced|payment.refunded;erp_procurement_unconfirmed:purchase_order.created;erp_not_deployed:order.invoiced|inventory.counted")
    expect(r.allow).toEqual({ erp_not_deployed: ["inventory.counted"] })
    expect(r.dropped.length).toBeGreaterThanOrEqual(6)
  })
  it("the catalogue lists no reason whose rows lack the exact event in payload", () => {
    expect(Object.keys(RELEASE_CATALOGUE).sort()).toEqual(["erp_amount_cancel_unconfirmed", "erp_not_deployed"])
    expect(RELEASE_CATALOGUE.erp_amount_cancel_unconfirmed).toEqual(["order.cancelled"])
  })
  it("the amount-cancel pair is listed explicitly or not at all (never by naming the reason alone)", () => {
    expect(parse("erp_amount_cancel_unconfirmed:order.cancelled").allow).toEqual({ erp_amount_cancel_unconfirmed: ["order.cancelled"] })
    expect(parse("erp_amount_cancel_unconfirmed").allow).toEqual({})
    expect(parse("erp_amount_cancel_unconfirmed:*").allow).toEqual({})
  })
  it("the catalogue has no booking reason: an allowlist naming it is dropped, never released, and the allowlist stays inactive", () => {
    expect(Object.keys(RELEASE_CATALOGUE)).not.toContain("erp_booking_unconfirmed")
    for (const v of ["erp_booking_unconfirmed:order.invoiced", "erp_booking_unconfirmed:*", "erp_booking_unconfirmed", "erp_booking_unconfirmed:deposit.received|order.invoiced|order.cancelled|payment.captured|payment.refunded|payment.reversed"]) {
      const r = parse(v)
      expect(r.allow).toEqual({})
      expect(r.dropped.length).toBeGreaterThan(0)
      expect(releaseAllowlistActive({ [RELEASE_ALLOWLIST_ENV]: v })).toBe(false)
    }
  })
  it("reasons that are never releasable are all outside the catalogue", () => {
    for (const reason of ["erp_booking_unconfirmed", "erp_procurement_unconfirmed", "erp_no_event_for_movement", "wire_unconfirmed", "pre_ledger", "reconciliation_required", "closed_period", "invoice_amended", "invoice_unverified"]) {
      expect(Object.keys(RELEASE_CATALOGUE)).not.toContain(reason)
      expect(parse(`${reason}:order.invoiced|payment.refunded|order.cancelled`).allow).toEqual({})
    }
  })
  it("ignores prototype keys", () => {
    expect(parse("__proto__:order.invoiced;constructor:x").allow).toEqual({})
  })
})
