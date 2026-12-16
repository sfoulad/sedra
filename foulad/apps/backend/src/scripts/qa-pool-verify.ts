import type { ExecArgs } from "@medusajs/framework/types"
import { verifyPoolRouting } from "../lib/foulad/erp/pool-validation"

/**
 * Read-only routing check for qa-pool-a and qa-pool-b (never run on deploy): npx medusa exec ./src/scripts/qa-pool-verify.ts
 * Prints one JSON line per business and a summary line; exits non-zero on any violation.
 */
export default async function run({ container }: ExecArgs) {
  const r = await verifyPoolRouting(container)
  for (const l of r.lines) console.log(JSON.stringify(l))
  console.log(JSON.stringify({ kind: "summary", ok: r.ok, violations: r.violations }))
  if (!r.ok) throw new Error("qa_pool_routing_violation")
}
