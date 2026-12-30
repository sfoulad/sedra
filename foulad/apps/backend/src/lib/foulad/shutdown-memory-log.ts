import { formatShutdownLine, type MemLogger } from "./memory-observation"

const INSTALLED = Symbol.for("sedra.shutdownMemoryLog.installed")

/**
 * Adds one passive listener per signal that logs a `[sedra-mem]` line (rss, heap, external, uptime) and returns.
 * It never calls process.exit and does not remove or replace any other listener: Medusa's own graceful-shutdown
 * handlers (registered by `medusa start`) keep running exactly as before. Installing twice is a no-op.
 */
export function installShutdownMemoryLog(
  logger: MemLogger,
  proc: Pick<NodeJS.Process, "on" | "memoryUsage" | "uptime"> = process,
  signals: string[] = ["SIGTERM"]
): boolean {
  const flagged = proc as any
  if (flagged[INSTALLED]) return false
  flagged[INSTALLED] = true
  for (const signal of signals) {
    ;(proc as any).on(signal, () => {
      try {
        const line = formatShutdownLine(signal, proc.memoryUsage(), proc.uptime())
        if (logger?.info) logger.info(line)
        else console.info(line)
      } catch {
        /* observation only */
      }
    })
  }
  return true
}
