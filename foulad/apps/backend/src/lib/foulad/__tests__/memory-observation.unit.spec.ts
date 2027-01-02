import { createMemTracker, formatMemLine, formatShutdownLine, MEM_LOG_PREFIX, withPeakRss } from "../memory-observation"
import { installShutdownMemoryLog } from "../shutdown-memory-log"
import { withHeartbeat } from "../jobs"

const MB = 1024 * 1024
const u = (rss: number) => ({ rss: rss * MB, heapUsed: 10 * MB, external: 2.5 * MB })

describe("memory observation formatting", () => {
  it("formats one greppable line with numbers only", () => {
    expect(formatMemLine("job:x:start", u(100))).toBe(`${MEM_LOG_PREFIX} job:x:start rss_mb=100 heap_used_mb=10 external_mb=2.5`)
    expect(MEM_LOG_PREFIX).toBe("[sedra-mem]")
  })

  it("sanitises the label so no free text can enter a line", () => {
    const line = formatMemLine("a b=secret\nzz", u(1))
    expect(line).not.toMatch(/\n/)
    expect(line).toContain(" a_b_secret_zz ")
  })

  it("adds uptime to the shutdown line", () => {
    expect(formatShutdownLine("SIGTERM", u(5), 12.4)).toBe(`${MEM_LOG_PREFIX} signal:SIGTERM rss_mb=5 heap_used_mb=10 external_mb=2.5 uptime_s=12`)
  })
})

describe("peak tracking", () => {
  it("keeps the highest rss seen at sample points and logs each", () => {
    const lines: string[] = []
    const seq = [u(100), u(300), u(200)]
    const t = createMemTracker("job:x", { logger: { info: (m) => lines.push(m) }, read: () => seq.shift()! })
    expect(t.peakRssMb()).toBeNull()
    t.sample("a")
    t.sample("b")
    t.sample("c")
    expect(t.peakRssMb()).toBe(300)
    expect(lines).toHaveLength(3)
    expect(lines.every((l) => l.startsWith(MEM_LOG_PREFIX))).toBe(true)
  })

  it("never throws when reading fails", () => {
    const t = createMemTracker("x", { read: () => { throw new Error("nope") } })
    expect(() => t.sample("a")).not.toThrow()
    expect(t.peakRssMb()).toBeNull()
  })

  it("withPeakRss is additive and leaves non-object details alone", () => {
    expect(withPeakRss({ a: 1 }, 7)).toEqual({ a: 1, peak_rss_mb: 7 })
    expect(withPeakRss(null, 7)).toEqual({ peak_rss_mb: 7 })
    expect(withPeakRss([1], 7)).toEqual([1])
    expect(withPeakRss("s", 7)).toBe("s")
    expect(withPeakRss({ a: 1 }, null)).toEqual({ a: 1 })
  })
})

describe("withHeartbeat records peak_rss_mb in details", () => {
  function fakeContainer() {
    const updates: any[] = []
    const gov = {
      listJobRuns: async () => [],
      createJobRuns: async (r: any) => ({ id: "j1", runs: 0, ...r }),
      updateJobRuns: async (r: any) => { updates.push(r); return { id: "j1", runs: 0, ...r } },
    }
    return { updates, container: { resolve: (k: string) => { if (k === "logger") throw new Error("none"); return gov } } }
  }
  let info: jest.SpyInstance
  beforeEach(() => { info = jest.spyOn(console, "info").mockImplementation(() => {}) })
  afterEach(() => info.mockRestore())

  it("adds the key beside the job's own details and logs start and end", async () => {
    const { updates, container } = fakeContainer()
    await withHeartbeat(container, "demo", async () => ({ checked: 3 }))
    const done = updates.find((x) => x.status === "succeeded")
    expect(done.details.checked).toBe(3)
    expect(typeof done.details.peak_rss_mb).toBe("number")
    expect(done.details.peak_rss_mb).toBeGreaterThan(0)
    const lines = info.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith(MEM_LOG_PREFIX))
    expect(lines.map((l) => l.split(" ")[1])).toEqual(["job:demo:start", "job:demo:end"])
  })

  it("keeps the failed-run details exactly as before, and still logs the end reading", async () => {
    const { updates, container } = fakeContainer()
    await expect(withHeartbeat(container, "demo", async () => { throw new Error("boom") })).rejects.toThrow("boom")
    const failed = updates.find((x) => x.status === "failed")
    expect(failed.details).toEqual({ error: "boom" })
    const lines = info.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith(MEM_LOG_PREFIX))
    expect(lines.map((l) => l.split(" ")[1])).toEqual(["job:demo:start", "job:demo:end"])
  })
})

describe("shutdown memory line", () => {
  it("logs once per signal, never exits, and is installed once", () => {
    const handlers: Record<string, Function[]> = {}
    const proc: any = { on: (s: string, f: Function) => (handlers[s] ??= []).push(f), memoryUsage: () => u(50), uptime: () => 90 }
    const lines: string[] = []
    const exit = jest.spyOn(process, "exit").mockImplementation((() => undefined) as any)
    expect(installShutdownMemoryLog({ info: (m) => lines.push(m) }, proc)).toBe(true)
    expect(installShutdownMemoryLog({ info: (m) => lines.push(m) }, proc)).toBe(false)
    expect(Object.keys(handlers)).toEqual(["SIGTERM"])
    expect(handlers.SIGTERM).toHaveLength(1)
    handlers.SIGTERM[0]()
    expect(lines).toEqual([`${MEM_LOG_PREFIX} signal:SIGTERM rss_mb=50 heap_used_mb=10 external_mb=2.5 uptime_s=90`])
    expect(exit).not.toHaveBeenCalled()
    exit.mockRestore()
  })
})
