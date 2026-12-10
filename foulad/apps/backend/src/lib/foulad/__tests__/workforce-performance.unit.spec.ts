import { delta, emptyPerf, rate, trendOf } from "../workforce/performance"

describe("workforce performance measures", () => {
  it("rates are null without a denominator and rounded to 3 places", () => {
    expect(rate(0, 0)).toBeNull()
    expect(rate(1, 3)).toBe(0.333)
    expect(rate(5, 5)).toBe(1)
  })
  it("a change is null when either side is unknown", () => {
    expect(delta(null, 0.5)).toBeNull()
    expect(delta(0.9, null)).toBeNull()
    expect(delta(0.9, 0.5)).toBe(0.4)
  })
  it("trend compares counts and rates between two periods", () => {
    const cur = emptyPerf(), prev = emptyPerf()
    cur.runs = { total: 10, succeeded: 9, failed: 1, success_rate: 0.9, avg_duration_ms: 100 }
    prev.runs = { total: 4, succeeded: 2, failed: 2, success_rate: 0.5, avg_duration_ms: 200 }
    cur.alerts.raised = 3; prev.alerts.raised = 5
    cur.tasks.completed = 2
    expect(trendOf(cur, prev)).toEqual({ runs_total: 6, success_rate: 0.4, alerts_raised: -2, resolution_rate: null, median_minutes_to_resolve: null, tasks_completed: 2 })
  })
})
