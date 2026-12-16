const writeKeys = jest.fn(async () => ({}))
const auditFn = jest.fn(async () => undefined)
let tenant: any
jest.mock("../../../api/foulad/app/_route", () => ({ appRoute: (o: any, fn: any) => Object.assign(async (req: any) => fn(req, req.body, { actor: { id: "admin_1" } }), { opts: o }) }))
jest.mock("../tenant-settings", () => ({ writeTenantSettingKeys: (...a: any[]) => (writeKeys as any)(...a) }))
jest.mock("../admin-audit", () => ({ audit: (...a: any[]) => (auditFn as any)(...a) }))
jest.mock("../pipeline", () => ({ resolveTenant: async (_c: any, ref: string) => (ref === "shop" ? tenant : null) }))
import { POST, GET } from "../../../api/foulad/app/admin/policy-gate/route"

describe("POST /sedra/app/admin/policy-gate (per-business emergency disable)", () => {
  beforeEach(() => { writeKeys.mockClear(); auditFn.mockClear(); tenant = { id: "ten_a", handle: "shop", settings: {} } })
  const post = (body: any) => (POST as any)({ scope: {}, body })

  it("is platform-administrator only", () => {
    expect((POST as any).opts.superAdmin).toBe(true)
    expect((GET as any).opts.superAdmin).toBe(true)
  })

  it("disables, audits with the reason, and is idempotent (second call writes nothing, still audited as changed:false)", async () => {
    const r1 = await post({ tenant: "shop", disabled: true, reason: "false positive" })
    expect(r1).toMatchObject({ business_disabled: true, changed: true })
    expect(writeKeys).toHaveBeenCalledWith({}, "ten_a", { policy_gate_disabled: true })
    expect(auditFn).toHaveBeenLastCalledWith({}, { id: "admin_1" }, "ten_a", "policy.gate.disable", "sensitive", { disabled: true, reason: "false positive" }, expect.objectContaining({ changed: true }))
    tenant.settings = { policy_gate_disabled: true }
    const r2 = await post({ tenant: "shop", disabled: true, reason: "false positive" })
    expect(r2).toMatchObject({ business_disabled: true, changed: false })
    expect(writeKeys).toHaveBeenCalledTimes(1)
    expect(auditFn).toHaveBeenCalledTimes(2)
  })

  it("re-enables and audits it", async () => {
    tenant.settings = { policy_gate_disabled: true }
    expect(await post({ tenant: "shop", disabled: false, reason: "resolved" })).toMatchObject({ business_disabled: false, changed: true })
    expect(auditFn).toHaveBeenLastCalledWith({}, { id: "admin_1" }, "ten_a", "policy.gate.enable", "sensitive", expect.anything(), expect.anything())
  })

  it("unknown business is not found and nothing is written", async () => {
    await expect(post({ tenant: "nope", disabled: true, reason: "test" })).rejects.toMatchObject({ code: "not_found" })
    expect(writeKeys).not.toHaveBeenCalled()
  })
})
