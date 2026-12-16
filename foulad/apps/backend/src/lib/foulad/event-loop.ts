import { monitorEventLoopDelay, performance } from "node:perf_hooks"

/**
 * Event-loop delay of this backend process (Node's perf_hooks.monitorEventLoopDelay).
 *
 * The backend runs on a small CPU share: one long synchronous task (a heavy report, a large JSON response) blocks
 * every other request in the same process, including the admin health check's own probes and timers. These numbers
 * make that visible instead of letting it look like a slow storefront.
 *
 * - The process-wide monitor samples every 20 ms and is rotated every 30 s; `eventLoopStats()` reports the worse of
 *   the current and the previous window, so it always covers the last 30 to 60 seconds.
 * - `measureEventLoop(fn)` measures the delay only while `fn` runs (used per health probe).
 * - Thresholds: the "Backend event loop" check is Degraded when p99 > EVENT_LOOP_DEGRADED_P99_MS (200 ms).
 *   A probe is flagged `backend_busy` when the loop was blocked for more than EVENT_LOOP_BUSY_MS (200 ms) at least
 *   once while the probe was in flight (its latency then includes time this process could not run).
 */
export const EVENT_LOOP_DEGRADED_P99_MS = 200
export const EVENT_LOOP_BUSY_MS = 200
const RESOLUTION_MS = 20
const WINDOW_MS = 30_000

export type EventLoopStats = { p99_ms: number; max_ms: number; mean_ms: number; window_s: number; samples: number }

const ms = (ns: number) => (Number.isFinite(ns) ? Math.round((ns / 1e6) * 10) / 10 : 0)
type Histogram = ReturnType<typeof monitorEventLoopDelay>
const snapshot = (h: Histogram, since: number): EventLoopStats => ({
  p99_ms: h.count ? ms(h.percentile(99)) : 0, max_ms: h.count ? ms(h.max) : 0, mean_ms: h.count ? ms(h.mean) : 0,
  window_s: Math.round((performance.now() - since) / 1000), samples: h.count,
})

let monitor: Histogram | null = null
let windowStart = 0
let previous: EventLoopStats | null = null

/** Starts the process-wide monitor (idempotent). The rotation timer is unref'd, so it never keeps the process alive. */
export function startEventLoopMonitor() {
  if (monitor) return
  monitor = monitorEventLoopDelay({ resolution: RESOLUTION_MS })
  monitor.enable()
  windowStart = performance.now()
  setInterval(() => {
    previous = snapshot(monitor!, windowStart)
    monitor!.reset()
    windowStart = performance.now()
  }, WINDOW_MS).unref()
}

/** Event-loop delay over the last 30-60 s (the worse of the current and the previous window). */
export function eventLoopStats(): EventLoopStats {
  startEventLoopMonitor()
  const cur = snapshot(monitor!, windowStart)
  if (!previous) return cur
  return {
    p99_ms: Math.max(cur.p99_ms, previous.p99_ms), max_ms: Math.max(cur.max_ms, previous.max_ms),
    mean_ms: cur.samples + previous.samples ? Math.round(((cur.mean_ms * cur.samples + previous.mean_ms * previous.samples) / (cur.samples + previous.samples)) * 10) / 10 : 0,
    window_s: cur.window_s + previous.window_s, samples: cur.samples + previous.samples,
  }
}

export const eventLoopStatus = (s: Pick<EventLoopStats, "p99_ms">) => (s.p99_ms > EVENT_LOOP_DEGRADED_P99_MS ? "degraded" : "ok") as "ok" | "degraded"

/**
 * Runs fn and reports the event-loop delay observed while it ran (p99 and max, in ms). Uses its own timer-drift
 * sampler anchored at the start of fn: a fresh perf_hooks histogram skips its first interval, so it would miss a
 * block that begins right after the probe starts.
 */
export async function measureEventLoop<T>(fn: () => Promise<T>): Promise<{ value: T; loop: { p99_ms: number; max_ms: number } }> {
  const lags: number[] = []
  let last = performance.now()
  const sample = () => { const now = performance.now(); lags.push(Math.max(0, now - last - RESOLUTION_MS)); last = now }
  const timer = setInterval(sample, RESOLUTION_MS)
  timer.unref()
  try {
    const value = await fn()
    sample() // the final stretch (a block just before fn settled)
    lags.sort((x, y) => x - y)
    const round = (v: number) => Math.round(v * 10) / 10
    const p99 = lags.length ? lags[Math.min(lags.length - 1, Math.ceil(lags.length * 0.99) - 1)] : 0
    return { value, loop: { p99_ms: round(p99), max_ms: round(lags[lags.length - 1] ?? 0) } }
  } finally {
    clearInterval(timer)
  }
}

export const isBusy = (loop: { max_ms: number }) => loop.max_ms > EVENT_LOOP_BUSY_MS
