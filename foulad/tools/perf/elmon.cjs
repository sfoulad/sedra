/**
 * Event-loop and process monitor, preloaded into the benchmarked server with NODE_OPTIONS=--require.
 * Needs no server code change, so the same measurement works on every branch.
 *
 * Every second it appends one JSON line to $PERF_ELMON_OUT.<pid>.jsonl:
 *   { t, dt_ms, el_p50_ms, el_p99_ms, el_max_ms, el_mean_ms, rss_mb, heap_mb, cpu_ms }
 * el_* are event-loop delays over that second (perf_hooks.monitorEventLoopDelay, 10 ms resolution);
 * cpu_ms is user+system CPU time the process used since the previous line (dt_ms later than it; a blocked event loop
 * stretches the interval).
 * Only the process that runs `medusa start` writes (npx wrappers and child tools are ignored).
 */
const out = process.env.PERF_ELMON_OUT
if (out && process.argv.some((a) => a === "start")) {
  const fs = require("fs")
  const { monitorEventLoopDelay } = require("perf_hooks")
  const h = monitorEventLoopDelay({ resolution: 10 })
  h.enable()
  let cpu = process.cpuUsage()
  let last = Date.now()
  const file = `${out}.${process.pid}.jsonl`
  const ms = (ns) => Math.round(ns / 1e4) / 100
  const timer = setInterval(() => {
    const c = process.cpuUsage(cpu)
    cpu = process.cpuUsage()
    const m = process.memoryUsage()
    const now = Date.now()
    const line = {
      t: now, dt_ms: now - last,
      el_p50_ms: ms(h.percentile(50)), el_p99_ms: ms(h.percentile(99)), el_max_ms: ms(h.max), el_mean_ms: ms(h.mean),
      rss_mb: Math.round(m.rss / 1048576), heap_mb: Math.round(m.heapUsed / 1048576), cpu_ms: Math.round((c.user + c.system) / 1000),
    }
    h.reset()
    last = now
    try { fs.appendFileSync(file, JSON.stringify(line) + "\n") } catch {}
  }, 1000)
  timer.unref()
}
