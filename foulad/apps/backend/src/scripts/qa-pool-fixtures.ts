import type { ExecArgs } from "@medusajs/framework/types"
import { ensureFixtures, FIXTURES_FLAG } from "../migration-scripts/erp-pool-validation-fixtures"

/**
 * Creates (idempotently) the qa-pool-a synthetic fixtures: SEDRA_QA_POOL_FIXTURES=1 npx medusa exec ./src/scripts/qa-pool-fixtures.ts
 * Prints one JSON line (handles, ids, outcomes; no secrets). Exits non-zero when a step was refused.
 */
export default async function run({ container }: ExecArgs) {
  if (process.env[FIXTURES_FLAG] !== "1") throw new Error(`${FIXTURES_FLAG}=1 is required`)
  const r = await ensureFixtures(container)
  console.log(JSON.stringify(r))
  const refused = r.outcome !== "ensured" || r.product.outcome === "refused" || r.identity.outcome === "refused" || r.product.price_ok === false
  if (refused) throw new Error("qa_pool_fixtures_refused")
}
