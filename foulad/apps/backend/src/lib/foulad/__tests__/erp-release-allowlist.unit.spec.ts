import { NEVER_RELEASABLE_REASONS, RELEASE_ALLOWLIST_ENV, RELEASE_CATALOGUE, parseReleaseAllowlist, releaseAllowlistActive } from "../erp/release-allowlist"

const parse = (v?: string) => parseReleaseAllowlist(v === undefined ? {} : { [RELEASE_ALLOWLIST_ENV]: v })

describe("release allowlist parsing (fail-closed)", () => {
  it("is empty by default", () => {
    expect(parse().allow).toEqual({})
    expect(releaseAllowlistActive({})).toBe(false)
  })
  it("maps each reason to the explicit set of types, inside the code catalogue only", () => {
    const r = parse("erp_not_deployed:inventory.adjusted|payment.refunded;erp_procurement_unconfirmed:purchase_order.create")
    expect(r.allow).toEqual({ erp_not_deployed: ["inventory.adjusted", "payment.refunded"], erp_procurement_unconfirmed: ["purchase_order.create"] })
    expect(r.dropped).toEqual([])
  })
  it("drops, never widens: unknown reasons and types, a reason with no types, wildcards, other reasons that exist as holds", () => {
    const r = parse("erp_not_deployed;erp_booking_unconfirmed:*;wire_unconfirmed:inventory.adjusted;erp_no_event_for_movement:inventory.adjusted;erp_amount_cancel_unconfirmed:order.invoiced|payment.refunded;erp_procurement_unconfirmed:purchase_order.created;erp_not_deployed:order.invoiced|inventory.counted")
    expect(r.allow).toEqual({ erp_not_deployed: ["inventory.counted"] })
    expect(r.dropped.length).toBeGreaterThanOrEqual(6)
  })
  it("the catalogue lists no reason whose rows lack the exact event in payload", () => {
    expect(Object.keys(RELEASE_CATALOGUE).sort()).toEqual(["credit_exceeds_invoice", "erp_amount_cancel_unconfirmed", "erp_credit_note_open", "erp_not_deployed", "erp_procurement_unconfirmed"])
    expect(RELEASE_CATALOGUE.erp_amount_cancel_unconfirmed).toEqual(["order.cancelled"])
  })
  it("the amount-cancel pair is listed explicitly or not at all (never by naming the reason alone)", () => {
    expect(parse("erp_amount_cancel_unconfirmed:order.cancelled").allow).toEqual({ erp_amount_cancel_unconfirmed: ["order.cancelled"] })
    expect(parse("erp_amount_cancel_unconfirmed").allow).toEqual({})
    expect(parse("erp_amount_cancel_unconfirmed:*").allow).toEqual({})
  })
  it("booking rows are never releasable: erp_booking_unconfirmed and erp_booking_unmapped are outside the catalogue, dropped by the parser and listed as never releasable", () => {
    for (const r of ["erp_booking_unconfirmed", "erp_booking_unmapped"]) {
      expect(Object.keys(RELEASE_CATALOGUE)).not.toContain(r)
      expect(NEVER_RELEASABLE_REASONS).toContain(r)
      for (const v of [`${r}:order.invoiced|payment.captured|deposit.received|payment.refunded`, r, `${r}:*`]) {
        const p = parse(v)
        expect(p.allow).toEqual({})
        expect(p.dropped.length).toBeGreaterThan(0)
      }
    }
    expect(parse("erp_not_deployed:inventory.adjusted;erp_booking_unconfirmed:order.invoiced").allow).toEqual({ erp_not_deployed: ["inventory.adjusted"] })
    expect(releaseAllowlistActive({ [RELEASE_ALLOWLIST_ENV]: "erp_booking_unconfirmed:order.invoiced" })).toBe(false)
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
    for (const reason of ["erp_booking_unconfirmed", "erp_no_event_for_movement", "wire_unconfirmed", "pre_ledger", "reconciliation_required", "closed_period", "invoice_amended", "invoice_unverified"]) {
      expect(Object.keys(RELEASE_CATALOGUE)).not.toContain(reason)
      expect(parse(`${reason}:order.invoiced|payment.refunded|order.cancelled`).allow).toEqual({})
    }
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
  it("booking rows are not releasable: erp_booking_unconfirmed is outside the catalogue, dropped by the parser and listed as never releasable", () => {
    expect(Object.keys(RELEASE_CATALOGUE)).not.toContain("erp_booking_unconfirmed")
    expect(NEVER_RELEASABLE_REASONS).toContain("erp_booking_unconfirmed")
    for (const v of ["erp_booking_unconfirmed:order.invoiced|payment.captured|deposit.received", "erp_booking_unconfirmed", "erp_booking_unconfirmed:*"]) {
      const r = parse(v)
      expect(r.allow).toEqual({})
      expect(r.dropped.length).toBeGreaterThan(0)
    }
    expect(parse("erp_not_deployed:inventory.adjusted;erp_booking_unconfirmed:order.invoiced").allow).toEqual({ erp_not_deployed: ["inventory.adjusted"] })
    expect(releaseAllowlistActive({ [RELEASE_ALLOWLIST_ENV]: "erp_booking_unconfirmed:order.invoiced" })).toBe(false)
  })
})
