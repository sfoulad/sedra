import { TENANT_MODULE } from "../../../modules/tenant"
import { isTestIdentity } from "./provisioning"

/**
 * READ-ONLY audit: businesses whose handle starts with "qa-" (which makes them test businesses: sandbox-only, hidden,
 * no registry checks) but that have an owner who is not a reserved test identity. Before handleBaseFor, a real
 * merchant named e.g. "QA Consulting" could get such a handle. Changes nothing; reports ids and handles only.
 */
type C = any

export async function qaHandleRealOwners(c: C) {
  const tenants = c.resolve(TENANT_MODULE)
  const all = await tenants.listTenants({}, { take: 10000 })
  const out: { tenant_id: string; handle: string; status: string; self_service: boolean; test_business_flag: boolean; real_owner_user_ids: string[] }[] = []
  for (const t of all.filter((x: any) => /^qa-/.test(x.handle ?? ""))) {
    const owners = await tenants.listTenantMembers({ tenant_id: t.id, actor_type: "user", role: "owner" }, { take: 50 })
    const real: string[] = []
    for (const m of owners) if (!(await isTestIdentity(c, m.actor_id))) real.push(m.actor_id)
    if (!real.length) continue
    const s = (typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings) ?? {}
    out.push({ tenant_id: t.id, handle: t.handle, status: t.status, self_service: s.onboarding?.self_service === true, test_business_flag: s.test_business === true, real_owner_user_ids: real })
  }
  return { checked: all.length, qa_handles: all.filter((x: any) => /^qa-/.test(x.handle ?? "")).length, real_owner_tenants: out }
}
