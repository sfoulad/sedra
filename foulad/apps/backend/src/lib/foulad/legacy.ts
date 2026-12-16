/**
 * Tracks use of the legacy /foulad/* and /store/foulad/* paths so they can be removed only after
 * every client has migrated to /sedra/*. Counts are per process (reset on deploy) and are also
 * written to the log as "[sedra-legacy]" lines, which survive in Railway logs.
 */
type Entry = { count: number; first_seen: string; last_seen: string }
const usage = new Map<string, Entry>()
const lastLog = new Map<string, number>()
/**
 * The user agent and the path are client-controlled, so the map is bounded: past MAX_KEYS distinct
 * (area, client) pairs, new clients are counted as "other" for their area, and past the small overflow
 * allowance for those per-area "other" rows everything new is counted under "other | other".
 */
export const MAX_KEYS = 1000
const OVERFLOW_KEYS = 50
const OTHER = "other"

function keyFor(area: string, client: string) {
  const key = `${area} | ${client}`
  if (usage.has(key) || usage.size < MAX_KEYS) return key
  const perArea = `${area} | ${OTHER}`
  if (usage.has(perArea) || usage.size < MAX_KEYS + OVERFLOW_KEYS) return perArea
  return `${OTHER} | ${OTHER}`
}

export function successorPath(path: string) {
  return path.replace(/^\/store\/foulad\//, "/store/sedra/").replace(/^\/foulad\//, "/sedra/")
}

export function recordLegacyUse(path: string, userAgent: string | undefined, logger?: { warn: (m: string) => void }) {
  const area = path.replace(/^\/(store\/)?foulad\/([^/]+).*$/, "/$1foulad/$2")
  const client = String(userAgent ?? "unknown").slice(0, 80)
  const key = keyFor(area, client)
  const now = new Date().toISOString()
  const e = usage.get(key) ?? { count: 0, first_seen: now, last_seen: now }
  e.count++
  e.last_seen = now
  usage.set(key, e)
  const t = Date.now()
  if (logger && (lastLog.get(key) ?? 0) < t - 60_000) {
    lastLog.set(key, t)
    const shown = key === `${area} | ${client}` ? client : OTHER
    logger.warn(`[sedra-legacy] ${area} used by "${shown}" (count ${e.count} since start)`)
  }
}

/** Test helper: clears the in-process counters. */
export function resetLegacyUsage() {
  usage.clear()
  lastLog.clear()
}

export function legacyUsage() {
  return [...usage.entries()].map(([k, v]) => {
    const [area, client] = k.split(" | ")
    return { area, client, ...v }
  }).sort((a, b) => b.count - a.count)
}
