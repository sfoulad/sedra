import { reseatSuiteOwner, SUITE_IDENTITY } from "../../../migration-scripts/qa-reseat-suite-owner"
import { TENANT_MODULE } from "../../../modules/tenant"

const tenantsData = [
  { id: "ten_shop", handle: "qa-shop", settings: { test_business: true } },
  { id: "ten_mkt", handle: "qa-market", settings: { test_business: true } },
  { id: "ten_real", handle: "foulad-store", settings: {} },
]
function setup(users: any[], members: any[] = [], tenants = tenantsData) {
  const created: any[] = []; const audits: any[] = []
  const c = {
    resolve: (k: string) => {
      if (k === TENANT_MODULE) return {
        listTenants: async (f: any) => tenants.filter((t) => t.handle === f.handle),
        listTenantMembers: async (f: any) => members.filter((m) => m.tenant_id === f.tenant_id && m.actor_id === f.actor_id),
        createTenantMembers: async (x: any) => { created.push(x); members.push(x); return x },
      }
      if (k === "user") return { listUsers: async (f: any) => users.filter((u) => u.email === f.email) }
      return { transaction: async (fn: any) => fn({}) }
    },
  }
  return { c, created, audits, insertAudit: async (_t: any, row: any) => { audits.push(row) } }
}

describe("qa-reseat-suite-owner", () => {
  it("seats the suite identity as owner of qa-shop and qa-market only, idempotently, with audit rows", async () => {
    const s = setup([{ id: "user_new", email: SUITE_IDENTITY }])
    const r = await reseatSuiteOwner(s.c, { insertAudit: s.insertAudit })
    expect(r.results.map((x) => x.outcome)).toEqual(["seated", "seated"])
    expect(s.created).toEqual([
      { tenant_id: "ten_shop", actor_type: "user", actor_id: "user_new", role: "owner" },
      { tenant_id: "ten_mkt", actor_type: "user", actor_id: "user_new", role: "owner" },
    ])
    expect(s.audits.every((a) => a.result_summary.platform_admin_changed === false)).toBe(true)
    const again = await reseatSuiteOwner(s.c, { insertAudit: s.insertAudit })
    expect(again.results.map((x) => x.outcome)).toEqual(["already_seated", "already_seated"])
    expect(s.created).toHaveLength(2)
  })
  it("refuses a business that is not a flagged permanent QA business, and does nothing without the identity", async () => {
    const s = setup([{ id: "u", email: SUITE_IDENTITY }], [], [{ id: "ten_shop", handle: "qa-shop", settings: {} }, ...tenantsData.slice(1)])
    const r = await reseatSuiteOwner(s.c, { insertAudit: s.insertAudit })
    expect(r.results[0]).toMatchObject({ handle: "qa-shop", outcome: "refused", reason: "not_permanent_qa" })
    const none = setup([])
    expect((await reseatSuiteOwner(none.c)).user).toBe("not_found")
    expect(none.created).toHaveLength(0)
  })
})
