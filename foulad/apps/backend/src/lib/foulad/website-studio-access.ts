import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { isTestBusiness } from "./test-business"

/**
 * Website Studio is off by default. It is on only for a business that is BOTH named in WEBSITE_STUDIO_QA_BUSINESSES (a
 * comma-separated list of business handles or ids, unset = nobody) AND a synthetic test business (test-business.ts), so
 * naming a real business there does not open it.
 */
export const studioAllowlist = (value: string | undefined = process.env.WEBSITE_STUDIO_QA_BUSINESSES) =>
  new Set(String(value ?? "").split(",").map((x) => x.trim()).filter(Boolean))

export async function studioEnabled(container: any, tenantId: string): Promise<boolean> {
  const list = studioAllowlist()
  if (!list.size) return false
  const t = await container.resolve(TENANT_MODULE).retrieveTenant(tenantId).catch(() => null)
  return !!t && (list.has(t.id) || list.has(t.handle)) && isTestBusiness(t)
}

/** Refuses Website Studio behaviour (compare, per-change discard, revision-bound publish) where it is off. */
export async function assertStudio(container: any, tenantId: string): Promise<void> {
  if (!(await studioEnabled(container, tenantId))) throw new FouladError("forbidden", "Website Studio is not switched on for this business", { reason: "website_studio_disabled" })
}

/** The view is offered to a credential only when every business it can reach has the Studio (and it reaches at least one). */
export async function studioEnabledForAll(container: any, tenantIds: string[]): Promise<boolean> {
  if (!tenantIds.length) return false
  for (const id of tenantIds) if (!(await studioEnabled(container, id))) return false
  return true
}
