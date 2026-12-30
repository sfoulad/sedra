/**
 * Observation-only memory readings for background jobs and the database backup. Every line starts with
 * MEM_LOG_PREFIX so it can be found with one search, and carries numbers only (MB, seconds) plus a fixed phase
 * label: no data, no configuration values. Nothing here changes what a job does; a failure while reading or
 * logging is swallowed.
 */
export const MEM_LOG_PREFIX = "[sedra-mem]"

const MB = 1024 * 1024

export type MemUsageLike = { rss: number; heapUsed: number; external: number }
export type MemLogger = { info?: (msg: string) => void } | null | undefined

function mb(bytes: number): number {
  return Math.round((bytes / MB) * 10) / 10
}

/** Rounds a byte count to MB with one decimal. */
export function bytesToMb(bytes: number): number {
  return mb(bytes)
}

/** One greppable line: `[sedra-mem] <label> rss_mb=.. heap_used_mb=.. external_mb=..` (+ optional numeric extras). */
export function formatMemLine(label: string, usage: MemUsageLike, extra: Record<string, number> = {}): string {
  const safeLabel = String(label).replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 80)
  const parts = [`rss_mb=${mb(usage.rss)}`, `heap_used_mb=${mb(usage.heapUsed)}`, `external_mb=${mb(usage.external)}`]
  for (const [k, v] of Object.entries(extra)) {
    if (/^[a-z_]+$/.test(k) && Number.isFinite(v)) parts.push(`${k}=${v}`)
  }
  return `${MEM_LOG_PREFIX} ${safeLabel} ${parts.join(" ")}`
}

export type MemTracker = {
  /** Logs one reading for this phase and folds its rss into the peak. */
  sample(phase: string): void
  /** Highest rss seen at a sample point, in MB; null before the first sample. */
  peakRssMb(): number | null
}

/**
 * Peak is sampled at phase points only (no timer). `read` and `logger` are injectable for tests; the default
 * reads process.memoryUsage() and writes through the given logger, falling back to console.
 */
export function createMemTracker(
  scope: string,
  opts: { logger?: MemLogger; read?: () => MemUsageLike } = {}
): MemTracker {
  const read = opts.read ?? (() => process.memoryUsage())
  let peak = 0
  let seen = false
  return {
    sample(phase: string) {
      try {
        const u = read()
        seen = true
        if (u.rss > peak) peak = u.rss
        const line = formatMemLine(`${scope}:${phase}`, u)
        if (opts.logger?.info) opts.logger.info(line)
        else console.info(line)
      } catch {
        /* observation must never affect the run */
      }
    },
    peakRssMb() {
      return seen ? mb(peak) : null
    },
  }
}

/** Resolves the container's logger if there is one; never throws. */
export function resolveMemLogger(container: any): MemLogger {
  try {
    return container?.resolve?.("logger") ?? null
  } catch {
    return null
  }
}

/** Adds `peak_rss_mb` to a job's details when those are an object (or empty); other shapes are left untouched. */
export function withPeakRss(details: any, peakMb: number | null): any {
  if (peakMb === null) return details
  if (details === undefined || details === null) return { peak_rss_mb: peakMb }
  if (typeof details === "object" && !Array.isArray(details)) return { ...details, peak_rss_mb: peakMb }
  return details
}

/** Process-level line for the shutdown signal: rss and uptime, numbers only. */
export function formatShutdownLine(signal: string, usage: MemUsageLike, uptimeSeconds: number): string {
  return formatMemLine(`signal:${signal}`, usage, { uptime_s: Math.round(uptimeSeconds) })
}
