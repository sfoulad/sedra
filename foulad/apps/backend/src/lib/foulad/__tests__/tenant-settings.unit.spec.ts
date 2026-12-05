/**
 * N3: settings writers write only their own top-level keys in one statement, so no writer can bring back a stale copy
 * of another key (for example a guest-checkout change reverting a just-recorded VAT registration).
 */
import { writeTenantSettingKeys } from "../tenant-settings"

describe("writeTenantSettingKeys", () => {
  const fake = (rows: any[] = [{ settings: { vat: { registered: true }, plan_code: "pro" } }]) => {
    const calls: any[] = []
    const pg = { raw: jest.fn(async (sql: string, b: any[]) => (calls.push({ sql, b }), { rows })) }
    return { calls, c: { resolve: (k: string) => (k === "__pg_connection__" ? pg : null) } }
  }

  it("sends only the given keys (|| merge, - removals) in one update and returns the stored settings", async () => {
    const f = fake()
    const s = await writeTenantSettingKeys(f.c, "ten_1", { plan_code: "pro", skipped: undefined }, ["demo"])
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0].sql).toMatch(/update foulad_tenant\s+set settings = \(\(case when jsonb_typeof\(settings\) = 'object' then settings else '\{\}'::jsonb end\) \|\| \?::jsonb\) - \?::text\[\]/)
    expect(f.calls[0].b).toEqual([JSON.stringify({ plan_code: "pro" }), ["demo"], "ten_1"])
    expect(s).toEqual({ vat: { registered: true }, plan_code: "pro" })
  })

  it("not found when the business does not exist", async () => {
    await expect(writeTenantSettingKeys(fake([]).c, "ten_x", { a: 1 })).rejects.toMatchObject({ code: "not_found" })
  })

  it("every converted writer goes through it instead of writing the whole settings object", () => {
    const fs = require("fs")
    const path = require("path")
    const root = path.join(__dirname, "../../..")
    for (const f of [
      "lib/foulad/checkout-policy.ts", "lib/foulad/offline-payments.ts", "lib/foulad/capabilities/offline-payments.ts", "lib/foulad/plans.ts",
      "api/foulad/app/admin/tenants/[id]/route.ts", "api/foulad/app/admin/tenants/[id]/convert-to-merchant/route.ts",
    ]) {
      const src = fs.readFileSync(path.join(root, f), "utf8")
      expect([f, src.includes("writeTenantSettingKeys(")]).toEqual([f, true])
      expect([f, /updateTenants\(\{[^}]*settings/.test(src)]).toEqual([f, false])
    }
    // The plan writers go through plans.ts (assignPlan), which uses writeTenantSettingKeys.
    for (const f of ["lib/foulad/billing.ts", "api/foulad/app/admin/tenants/[id]/entitlements/route.ts"]) {
      const src = fs.readFileSync(path.join(root, f), "utf8")
      expect([f, src.includes("assignPlan(")]).toEqual([f, true])
      expect([f, /updateTenants\(\{[^}]*settings/.test(src)]).toEqual([f, false])
    }
  })
})
