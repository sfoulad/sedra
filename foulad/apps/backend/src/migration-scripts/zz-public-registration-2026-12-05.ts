import type { MedusaContainer } from "@medusajs/framework/types"
import { BUSINESS_MODULE } from "../modules/business"
import { getPolicy, setPolicy } from "../lib/foulad/onboarding/policy"

/**
 * Owner decision 2026-12-05: public self-service registration, with the free Start package for new businesses.
 * Runs once at deploy (after seed-commercial-packages, hence the name) and sets the two stored policy settings when
 * they differ, recorded in the policy history under the owner's decision. Platform Admin can change them afterwards.
 * Nothing else changes: no business, plan or account is touched.
 */
export async function enablePublicRegistration(container: MedusaContainer) {
  const [start] = await (container.resolve(BUSINESS_MODULE) as any).listPlans({ code: "start", status: "active" }, { take: 1 })
  if (!start) throw new Error("The Start package does not exist yet")
  const policy = await getPolicy(container)
  const changed: string[] = []
  const by = "system:owner-decision-2026-12-05"
  const reason = "Owner decision 2026-12-05: public self-service registration with the free Start package"
  if (policy.free_plan_code !== "start") { await setPolicy(container, by, "free_plan_code", "start", reason); changed.push("free_plan_code") }
  if (policy.registration_mode !== "public") { await setPolicy(container, by, "registration_mode", "public", reason); changed.push("registration_mode") }
  return { changed }
}

export default async function publicRegistrationScript({ container }: { container: MedusaContainer }) {
  const log: any = container.resolve("logger")
  try {
    log.info(`[sedra] public registration: ${JSON.stringify(await enablePublicRegistration(container))}`)
  } catch (e) {
    // Rethrown: the script is not recorded as run, so the next deploy retries it.
    log.error(`[sedra] public registration failed: ${(e as Error).message}`)
    throw e
  }
}
