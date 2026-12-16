import { migratePlanVersion } from "../plans"

jest.mock("../tenant-settings", () => ({ ...jest.requireActual("../tenant-settings"), writeTenantSettingKeys: jest.fn(async () => undefined) }))

const tenants = [
  { id: "ten_A", settings: { plan_code: "pro", plan_version: 1 } },
  { id: "ten_B", settings: { plan_code: "pro", plan_version: 2 } },
  { id: "ten_C", settings: { plan_code: "start", plan_version: 1 } },
]
const c = { resolve: (k: any) => ({
  listPlans: async () => [{ code: "pro", version: 2, status: "active" }],
  listTenants: async () => tenants,
}) }

describe("plan migration preview", () => {
  it("dry run reports who would move and changes nothing", async () => {
    const { writeTenantSettingKeys } = require("../tenant-settings")
    const r = await migratePlanVersion(c, "pro", { dry_run: true })
    expect(r).toMatchObject({ dry_run: true, to_version: 2, moved: 1, businesses: [{ tenant_id: "ten_A", from_version: 1 }] })
    expect(writeTenantSettingKeys).not.toHaveBeenCalled()
  })
})
