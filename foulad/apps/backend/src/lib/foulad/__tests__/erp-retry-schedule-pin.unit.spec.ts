import { ERP_BACKOFF_BASE_MS, ERP_BACKOFF_MAX_MS, ERP_HOLD_BACKOFF_BASE_MS, ERP_HOLD_BACKOFF_MAX_MS, ERP_MAX_ATTEMPTS, backoffMs, holdBackoffMs } from "../erp/outbox"

/**
 * Pins the outbox retry schedule as it is on main. Any change that alters a delay, a cap or the dead-letter threshold fails here, whichever PR makes it.
 * The literals are the schedule (not recomputed from the constants), so a change of a constant is also caught.
 */
describe("ERP outbox retry schedule (pinned)", () => {
  it("constants", () => {
    expect(ERP_BACKOFF_BASE_MS).toBe(30_000)
    expect(ERP_BACKOFF_MAX_MS).toBe(3_600_000)
    expect(ERP_MAX_ATTEMPTS).toBe(30)
    expect(ERP_HOLD_BACKOFF_BASE_MS).toBe(300_000)
    expect(ERP_HOLD_BACKOFF_MAX_MS).toBe(21_600_000)
  })

  it("attempt N to delay (ms): no jitter and full +20% jitter", () => {
    const low = [30000, 60000, 120000, 240000, 480000, 960000, 1920000, 3600000, 3600000, 3600000]
    low.forEach((ms, i) => {
      expect(backoffMs(i + 1, () => 0)).toBe(ms)
      expect(backoffMs(i + 1, () => 1)).toBe(Math.round(ms * 1.2))
    })
    expect(backoffMs(0, () => 0)).toBe(30000)
    expect(backoffMs(ERP_MAX_ATTEMPTS, () => 0)).toBe(3_600_000)
    expect(backoffMs(ERP_MAX_ATTEMPTS, () => 1)).toBe(4_320_000)
    expect(backoffMs(3, () => 0.5)).toBe(132000)
  })

  it("held-row recheck delay (ms): clamped to [5 min, 6 h]", () => {
    const mid = [300000, 600000, 1200000, 2400000, 4800000, 9600000, 19200000, 21600000]
    mid.forEach((ms, i) => expect(holdBackoffMs(i, () => 0.5)).toBe(Math.min(21_600_000, Math.max(300_000, ms))))
    expect(holdBackoffMs(0, () => 0)).toBe(300000)
    expect(holdBackoffMs(100, () => 1)).toBe(21_600_000)
    expect(holdBackoffMs(100, () => 0)).toBe(17_280_000)
  })
})

describe("held-row release keeps the schedule (#397)", () => {
  // A source pin: the release statement resets attempts and never moves next_attempt_at earlier (greatest of the stored value and now). The real-PG
  // behaviour is pinned in integration-tests/http/erp-retry-schedule-pin.spec.ts; this fails at once when the statement itself changes.
  it("release-held.ts sets attempts = 0 and next_attempt_at = greatest(coalesce(next_attempt_at, now), now)", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src: string = require("node:fs").readFileSync(require("node:path").join(__dirname, "../erp/release-held.ts"), "utf8")
    // #411 made the later-of expression a variable: every hold reason but credit_note_open keeps the greatest-of-stored-and-now rule; that one
    // hold has its own deliberate re-check time (greatest of two supplied instants), which is still never earlier than now.
    expect(src).toContain('"greatest(coalesce(next_attempt_at, ?::timestamptz), ?::timestamptz)"')
    expect(src).toContain("attempts = 0, next_attempt_at = ${laterOf}")
  })
})
