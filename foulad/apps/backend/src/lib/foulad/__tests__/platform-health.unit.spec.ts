import { createServer, Server } from "node:http"
import { AddressInfo } from "node:net"
import { EVENT_LOOP_BUSY_MS, EVENT_LOOP_DEGRADED_P99_MS, eventLoopStats, eventLoopStatus, measureEventLoop } from "../event-loop"
import { attributed, BACKUP_STALE_MS, backupStatus, eventLoopProbe, http, PROBE_DEGRADED_MS, platformHealth } from "../platform-health"

const block = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { /* busy */ } }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Polls until cond() holds (the loop is free between polls, so the sampler's timer runs). */
const until = async (cond: () => boolean, what: string, timeoutMs = 10_000) => {
  const end = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

describe("backend event loop check", () => {
  it("keeps documented thresholds", () => {
    expect(EVENT_LOOP_DEGRADED_P99_MS).toBe(200)
    expect(EVENT_LOOP_BUSY_MS).toBe(200)
    expect(PROBE_DEGRADED_MS).toBe(2500)
  })

  it("is ok at or below the p99 threshold and degraded above it", () => {
    expect(eventLoopStatus({ p99_ms: 0 })).toBe("ok")
    expect(eventLoopStatus({ p99_ms: 200 })).toBe("ok")
    expect(eventLoopStatus({ p99_ms: 200.1 })).toBe("degraded")
  })

  it("reports p99 and max over the window and turns degraded after a long block", async () => {
    // The sampler (perf_hooks histogram) discards its first interval and records one delta per later tick. Block only
    // once it has recorded a few ticks, and read the result only once it has recorded the tick that follows the block;
    // fixed sleeps do not guarantee either when the loop is slow to start or the machine is loaded.
    await until(() => eventLoopStats().samples >= 3, "the sampler to record its first ticks")
    const before = eventLoopStats().samples
    block(450)
    await until(() => eventLoopStats().samples > before, "the sampler to record the tick after the block")
    const s = eventLoopStats()
    expect(s.max_ms).toBeGreaterThan(300)
    expect(s.samples).toBeGreaterThan(0)
    const p = eventLoopProbe()
    expect(p.name).toBe("backend_event_loop")
    expect(p.max_ms).toBe(s.max_ms)
    expect(p.threshold_ms).toBe(200)
    expect(p.status).toBe(eventLoopStatus(s))
    expect(p.detail).toMatch(/p99 .* ms, max .* ms over the last \d+ s/)
  })

  it("measures the loop only while the function runs", async () => {
    const quiet = await measureEventLoop(async () => { await sleep(80); return 1 })
    expect(quiet.value).toBe(1)
    expect(quiet.loop.max_ms).toBeLessThan(EVENT_LOOP_BUSY_MS)
    const busy = await measureEventLoop(async () => { await sleep(30); block(400); await sleep(30); return 2 })
    expect(busy.loop.max_ms).toBeGreaterThan(EVENT_LOOP_BUSY_MS)
  })
})

describe("probe attribution", () => {
  let server: Server
  let url: string
  let delay = 0
  beforeAll(async () => {
    server = createServer((_, res) => setTimeout(() => res.end("ok"), delay))
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  })
  afterAll(() => new Promise<void>((r) => server.close(() => r())))

  it("a fast probe on an idle loop has no attribution fields", async () => {
    delay = 0
    const p = await attributed(() => http("storefront_x", url))
    expect(p.status).toBe("ok")
    expect(p.backend_busy).toBeUndefined()
    expect(p.event_loop_max_ms).toBeUndefined()
    expect(Number.isInteger(p.latency_ms)).toBe(true)
  })

  it("flags backend_busy when the loop is blocked during the probe and keeps the measured status", async () => {
    delay = 50
    const run = attributed(() => http("storefront_x", url))
    await sleep(10)
    block(450)
    const p = await run
    expect(p.backend_busy).toBe(true)
    expect(p.event_loop_max_ms).toBeGreaterThan(EVENT_LOOP_BUSY_MS)
    expect(typeof p.event_loop_p99_ms).toBe("number")
    // Status is still the measured one: under 2,500 ms is ok, even though the loop was busy.
    expect(p.status).toBe(p.latency_ms! > PROBE_DEGRADED_MS ? "degraded" : "ok")
  })

  it("does not suppress degraded: a slow probe stays degraded with or without a busy loop", async () => {
    delay = 0
    const p = await attributed(async () => ({ name: "storefront_y", status: "degraded" as const, latency_ms: 3950, detail: "HTTP 200" }))
    expect(p.status).toBe("degraded")
    expect(p.latency_ms).toBe(3950)
  })
})

describe("platformHealth", () => {
  const container = {
    resolve: (k: string) => {
      if (k === "logger") return { info: jest.fn(), warn: jest.fn() }
      if (k === "__pg_connection__") return { raw: async () => ({ rows: [] }) }
      return { listJobRuns: async () => [] }
    },
  }

  it("keeps every existing check and adds the backend event loop check", async () => {
    process.env.SEDRA_PROBE_URLS = "storefront_midad=http://127.0.0.1:9/"
    delete process.env.REDIS_URL
    const h = await platformHealth(container)
    const names = h.services.map((s: any) => s.name)
    expect(names).toEqual(["postgres", "redis", "background_jobs", "database_backup", "storefront_midad", "backend_event_loop"])
    const loop = h.services.find((s: any) => s.name === "backend_event_loop")
    expect(["ok", "degraded"]).toContain(loop.status)
    expect(typeof loop.p99_ms).toBe("number")
    expect(typeof loop.max_ms).toBe("number")
    expect(h.overall).toBe("down") // the unreachable storefront is down; nothing is hidden
    expect(h.cached).toBe(false)
    delete process.env.SEDRA_PROBE_URLS
  })
})

describe("database backup check", () => {
  const now = Date.UTC(2026, 11, 25, 12)
  const at = (msAgo: number) => new Date(now - msAgo).toISOString()
  const status = (row: any, configured = true, production = true) => backupStatus(row, configured, production, now).status

  it("is not ok when production has no backup configured, even with no run recorded", () => {
    expect(status(undefined, false, true)).toBe("degraded")
    expect(status(undefined, false, false)).toBe("not_configured")
  })

  it("is degraded when no run is recorded, the last one failed, or it is stale", () => {
    expect(status(undefined)).toBe("degraded")
    expect(status({ status: "failed", last_finished_at: at(1000) })).toBe("degraded")
    expect(status({ status: "succeeded", last_finished_at: at(BACKUP_STALE_MS + 1) })).toBe("degraded")
    expect(status({ status: "succeeded", last_finished_at: at(BACKUP_STALE_MS) })).toBe("ok")
  })

  it("is degraded when a run hangs", () => {
    expect(status({ status: "running", last_started_at: at(60_000) })).toBe("ok")
    expect(status({ status: "running", last_started_at: at(2 * 3_600_000) })).toBe("degraded")
  })
})
