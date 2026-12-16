import type { ExecArgs } from "@medusajs/framework/types"
import { mixedParticipations } from "../lib/foulad/participation"

/**
 * READ-ONLY, not run automatically: `npx medusa exec ./src/scripts/qa-mixed-participations.js` (from .medusa/server).
 * Lists open marketplace participations that mix test and real businesses (for example a qa- business approved in a
 * real marketplace), so production can be checked before and after the isolation fixes. Changes nothing; logs ids,
 * handles and statuses only.
 */
export default async function qaMixedParticipationsScript({ container }: ExecArgs) {
  const r = await mixedParticipations(container)
  container.resolve("logger").info(`[sedra] mixed test/real marketplace participations (read-only, nothing changed): ${JSON.stringify(r)}`)
}
