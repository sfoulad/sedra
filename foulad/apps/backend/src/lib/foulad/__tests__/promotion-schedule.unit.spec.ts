import { assertDeletable, assertWindow, parseInstant, scheduleState, widensDiscount, windowOf } from "../promotion-schedule"

const d = (s: string) => new Date(s)
const NOW = d("2026-12-16T12:00:00Z")

describe("promotion window rules", () => {
  it("parses only ISO date-times with an offset", () => {
    expect(parseInstant("2026-12-20T00:00:00+03:00", "starts_at")?.toISOString()).toBe("2026-12-19T21:00:00.000Z")
    expect(parseInstant(null, "x")).toBeNull()
    expect(parseInstant(undefined, "x")).toBeNull()
    expect(() => parseInstant("2026-12-20", "starts_at")).toThrow(/ISO date-time/)
    expect(() => parseInstant("2026-12-20T00:00:00", "starts_at")).toThrow(/offset/)
    expect(() => parseInstant("2026-13-40T00:00:00Z", "starts_at")).toThrow()
  })
  it("refuses an end before the start, an end in the past, and accepts open windows", () => {
    expect(() => assertWindow({ starts_at: d("2026-12-20T00:00:00Z"), ends_at: d("2026-12-19T00:00:00Z") }, NOW)).toThrow(/after starts_at/)
    expect(() => assertWindow({ starts_at: null, ends_at: d("2026-12-01T00:00:00Z") }, NOW)).toThrow(/future/)
    expect(assertWindow({ starts_at: d("2026-12-01T00:00:00Z"), ends_at: null }, NOW).ends_at).toBeNull()
    expect(assertWindow({ starts_at: null, ends_at: null }, NOW)).toEqual({ starts_at: null, ends_at: null })
  })
  it("derives the schedule state", () => {
    expect(scheduleState({ starts_at: null, ends_at: null }, NOW)).toBe("unscheduled")
    expect(scheduleState({ starts_at: d("2026-12-20T00:00:00Z"), ends_at: null }, NOW)).toBe("scheduled")
    expect(scheduleState({ starts_at: d("2026-12-01T00:00:00Z"), ends_at: d("2026-12-31T00:00:00Z") }, NOW)).toBe("running")
    expect(scheduleState({ starts_at: null, ends_at: d("2026-12-16T12:00:00Z") }, NOW)).toBe("ended")
  })
  it("reads a campaign as a window", () => {
    expect(windowOf(null)).toEqual({ starts_at: null, ends_at: null })
    expect(windowOf({ starts_at: "2026-12-01T00:00:00Z", ends_at: null }).starts_at?.toISOString()).toBe("2026-12-01T00:00:00.000Z")
  })
  it("flags only edits that widen a discount", () => {
    const w = { starts_at: d("2026-12-10T00:00:00Z"), ends_at: d("2026-12-31T00:00:00Z") }
    const base = { value: 10, window: w }
    expect(widensDiscount(base, { value: 10, window: w })).toBe(false)
    expect(widensDiscount(base, { value: 5, window: w })).toBe(false)
    expect(widensDiscount(base, { value: 11, window: w })).toBe(true)
    expect(widensDiscount(base, { value: 10, window: { ...w, ends_at: d("2027-01-31T00:00:00Z") } })).toBe(true)
    expect(widensDiscount(base, { value: 10, window: { ...w, ends_at: null } })).toBe(true)
    expect(widensDiscount(base, { value: 10, window: { ...w, ends_at: d("2026-12-20T00:00:00Z") } })).toBe(false)
    expect(widensDiscount(base, { value: 10, window: { ...w, starts_at: null } })).toBe(true)
    expect(widensDiscount(base, { value: 10, window: { ...w, starts_at: d("2026-12-01T00:00:00Z") } })).toBe(true)
    expect(widensDiscount({ value: 10, window: { starts_at: null, ends_at: null } }, { value: 10, window: { starts_at: d("2026-12-20T00:00:00Z"), ends_at: null } })).toBe(false)
  })
  it("keeps a used promotion for the record", () => {
    expect(() => assertDeletable({ used: 2 })).toThrow(/already used/)
    expect(() => assertDeletable({ used: 0 })).not.toThrow()
    expect(() => assertDeletable({})).not.toThrow()
  })
  it("matches Medusa's pricing boundary: running from starts_at inclusive until ends_at exclusive", () => {
    // @medusajs/promotion listActivePromotions: starts_at null or <= now, ends_at null or > now.
    const start = new Date("2026-12-20T00:00:00Z"), end = new Date("2026-12-31T00:00:00Z")
    const w = { starts_at: start, ends_at: end }
    expect(scheduleState(w, new Date(start.getTime() - 1))).toBe("scheduled")
    expect(scheduleState(w, start)).toBe("running")
    expect(scheduleState(w, new Date(end.getTime() - 1))).toBe("running")
    expect(scheduleState(w, end)).toBe("ended")
  })
})
