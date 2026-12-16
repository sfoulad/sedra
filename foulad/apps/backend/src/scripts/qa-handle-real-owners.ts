import type { ExecArgs } from "@medusajs/framework/types"
import { qaHandleRealOwners } from "../lib/foulad/onboarding/qa-handle-audit"

/**
 * READ-ONLY, not run automatically: `npx medusa exec ./src/scripts/qa-handle-real-owners.js` (from .medusa/server).
 * Lists businesses with a "qa-" handle (treated as test businesses) that have an owner who is not a reserved test
 * identity, so production can be checked after the handle fix. Changes nothing; logs ids and handles only.
 */
export default async function qaHandleRealOwnersScript({ container }: ExecArgs) {
  const r = await qaHandleRealOwners(container)
  container.resolve("logger").info(`[sedra] qa- handles with real owners (read-only, nothing changed): ${JSON.stringify(r)}`)
}
