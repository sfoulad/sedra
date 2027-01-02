import type { MedusaContainer } from "@medusajs/framework/types"
import { installShutdownMemoryLog } from "../lib/foulad/shutdown-memory-log"
import { resolveMemLogger } from "../lib/foulad/memory-observation"

/** Observation only: logs one `[sedra-mem]` line when SIGTERM arrives. Medusa's own shutdown handling is unchanged. */
export default async function shutdownMemoryLog(container: MedusaContainer) {
  installShutdownMemoryLog(resolveMemLogger(container))
}
