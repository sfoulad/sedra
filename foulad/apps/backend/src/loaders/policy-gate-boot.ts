import type { MedusaContainer } from "@medusajs/framework/types"
import { logGateBootState } from "../lib/foulad/business-policy-gate"

/** Logs the state of the deployment-wide policy gate switch once at process start (see business-policy-gate.ts). */
export default async function policyGateBoot(container: MedusaContainer) {
  let logger: any
  try { logger = container.resolve("logger") } catch { /* no logger */ }
  logGateBootState(logger)
}
