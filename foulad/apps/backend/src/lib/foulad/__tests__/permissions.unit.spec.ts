import { actorPermissions, hasPermission, permissionFor, withOverride } from "../permissions"

describe("business permissions", () => {
  it("defaults follow roles; owners always hold them", () => {
    expect(permissionFor("manager", undefined, "payments.record")).toBe(true)
    expect(permissionFor("operator", undefined, "payments.record")).toBe(false)
    expect(permissionFor("manager", undefined, "payments.reverse")).toBe(false)
    expect(permissionFor("owner", false, "payments.reverse")).toBe(true)
    expect(permissionFor(null, true, "payments.record")).toBe(false)
  })
  it("owners grant or withdraw per member; null returns to the default", () => {
    const t: any = { id: "ten_1", settings: {} }
    t.settings.permission_overrides = withOverride(t, "payments.record", "user_op", true)
    const op: any = { type: "user", id: "user_op", platformAdmin: false, scopes: "*", memberships: { ten_1: "operator" } }
    expect(hasPermission(op, t, "payments.record")).toBe(true)
    t.settings.permission_overrides = withOverride(t, "payments.record", "user_op", null)
    expect(hasPermission(op, t, "payments.record")).toBe(false)
    const mgr: any = { ...op, id: "user_m", memberships: { ten_1: "manager" } }
    t.settings.permission_overrides = withOverride(t, "payments.record", "user_m", false)
    expect(hasPermission(mgr, t, "payments.record")).toBe(false)
  })
  it("machine credentials never hold people permissions", () => {
    const ai: any = { type: "api_client", id: "apic_1", platformAdmin: false, scopes: "*", memberships: { ten_1: "owner" } }
    expect(hasPermission(ai, { id: "ten_1", settings: {} }, "payments.record")).toBe(false)
  })
})

describe("actorPermissions (self effective-permissions read)", () => {
  const base: any = { type: "user", id: "user_op", platformAdmin: false, scopes: "*", memberships: { ten_1: "operator" } }
  const tenant = () => ({ id: "ten_1", settings: {} as any })
  it("reports role defaults and the per-person override with its source", () => {
    const t = tenant()
    expect(actorPermissions(base, t)["payments.record"]).toEqual({ allowed: false, source: "role_default" })
    t.settings.permission_overrides = withOverride(t, "payments.record", "user_op", true)
    expect(actorPermissions(base, t)["payments.record"]).toEqual({ allowed: true, source: "granted_or_revoked" })
    expect(actorPermissions(base, t)["payments.confirm"]).toEqual({ allowed: false, source: "role_default" })
  })
  it("agrees with hasPermission for every key", () => {
    const t = tenant()
    t.settings.permission_overrides = withOverride(t, "payments.confirm", "user_op", true)
    for (const [k, v] of Object.entries(actorPermissions(base, t))) expect((v as any).allowed).toBe(hasPermission(base, t, k as any))
  })
  it("only ever reads the caller's own override", () => {
    const t = tenant()
    t.settings.permission_overrides = withOverride(t, "payments.record", "someone_else", true)
    expect(actorPermissions(base, t)["payments.record"].allowed).toBe(false)
  })
  it("owners hold all; vendor seats, machines and non-members hold none", () => {
    const t = tenant()
    expect(Object.values(actorPermissions({ ...base, memberships: { ten_1: "owner" } }, t)).every((v: any) => v.allowed && v.source === "owner")).toBe(true)
    const vendor = { ...base, memberships: { ten_1: "manager" }, vendorScopes: { ten_1: "ven_1" } }
    expect(actorPermissions(vendor, t)["payments.record"]).toEqual({ allowed: false, source: "vendor_seat" })
    expect(actorPermissions({ ...base, type: "api_client", memberships: { ten_1: "owner" } }, t)["payments.record"]).toEqual({ allowed: false, source: "machine" })
    expect(actorPermissions({ ...base, memberships: {} }, t)["payments.record"]).toEqual({ allowed: false, source: "none" })
  })
})
