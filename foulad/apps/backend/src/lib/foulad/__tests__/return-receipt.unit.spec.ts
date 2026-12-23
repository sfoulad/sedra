jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => [], stockLocationIds: async () => [] }, assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), tenantCategoryIds: jest.fn(), scopedProductId: jest.fn() }))
import { actorPermissions, hasPermission, permissionFor } from "../permissions"
import { ACT_AS_DENIED_PERMISSIONS, ACT_AS_FINANCIAL_EXTRA, actAsBlocksCapability } from "../act-as-audit"
import { getCapability, describeCapability } from "../registry"
import "../capabilities"
import { confirmReceipt, planReceipt } from "../return-receipt"

const KEY = "orders.returns.receive" as const
const CAP = "orders.returns.confirm_receipt"
const tenant = (overrides: Record<string, Record<string, boolean>> = {}) => ({ id: "ten_a", settings: { permission_overrides: overrides } })
const person = (role: "owner" | "manager" | "operator" | "viewer", extra: Record<string, unknown> = {}) => ({ type: "user" as const, id: `u_${role}`, scopes: "*" as const, platformAdmin: false, memberships: { ten_a: role }, ...extra }) as any

describe("orders.returns.receive: the explicit per-person permission", () => {
  it("is held by owners by design (every permission is) and by nobody else by default: managers and operators need a grant", () => {
    expect(permissionFor("owner", undefined, KEY)).toBe(true)
    expect(permissionFor("manager", undefined, KEY)).toBe(false)
    expect(permissionFor("operator", undefined, KEY)).toBe(false)
    expect(permissionFor("viewer", undefined, KEY)).toBe(false)
    // Not implied by order management: a manager holds payments.record by role, and still not this.
    expect(permissionFor("manager", undefined, "payments.record")).toBe(true)
  })

  it("an owner can grant it to a manager or an operator per person, and withdraw it again (never from the owner role)", () => {
    expect(hasPermission(person("manager"), tenant({ [KEY]: { u_manager: true } }), KEY)).toBe(true)
    expect(hasPermission(person("operator"), tenant({ [KEY]: { u_operator: true } }), KEY)).toBe(true)
    expect(hasPermission(person("manager"), tenant({ [KEY]: { u_other: true } }), KEY)).toBe(false) // another person's grant is not mine
    expect(hasPermission(person("manager"), tenant({ [KEY]: { u_manager: false } }), KEY)).toBe(false)
    expect(hasPermission(person("owner"), tenant({ [KEY]: { u_owner: false } }), KEY)).toBe(true)
  })

  it("AI assistants, integrations and devices never hold it, whatever their scopes or an override says", () => {
    for (const type of ["api_client", "device"] as const) {
      expect(hasPermission({ ...person("owner"), type }, tenant({ [KEY]: { u_owner: true } }), KEY)).toBe(false)
      expect(actorPermissions({ ...person("owner"), type }, tenant())[KEY]).toEqual({ allowed: false, source: "machine" })
    }
  })

  it("an administrator acting as the business does not hold it, even with an owner membership or a grant", () => {
    const acting = person("owner", { actingAs: { grantId: "g", tenantId: "ten_a" } })
    expect(hasPermission(acting, tenant({ [KEY]: { u_owner: true } }), KEY)).toBe(false)
    expect(actorPermissions(acting, tenant())[KEY]).toEqual({ allowed: false, source: "act_as_restricted" })
    expect(ACT_AS_DENIED_PERMISSIONS).toContain(KEY)
    expect(ACT_AS_FINANCIAL_EXTRA).toContain(CAP)
    expect(actAsBlocksCapability(acting, "ten_a", getCapability(CAP)!)).toBe(true)
  })
})

describe("orders.returns.confirm_receipt: registry flags (people only, MCP exempt)", () => {
  const cap = getCapability(CAP)!
  it("is a people-only, permission-gated write with no proposal or approval path", () => {
    expect(cap).toBeDefined()
    expect(cap).toMatchObject({ action: "write", humanOnly: true, permission: KEY, tenantScoped: true })
    expect(cap.mcpExempt).toMatch(/AI assistants cannot confirm/)
    expect(cap.humanApproval).toBeFalsy()
    expect(cap.apiClientApproval).toBeUndefined()
    expect(cap.machineAccess).toBeFalsy()
    expect(cap.vendorAware).toBeFalsy()
    expect(cap.feature).toBeUndefined() // no new flag, and nothing defaults on
    const d = describeCapability(cap)
    expect(d).toMatchObject({ human_only: true, requires_approval: false, permission: KEY, requires_idempotency_key: true, supports_dry_run: true })
    expect(d).not.toHaveProperty("machine_access")
  })

  it("the handler refuses a non-person, an acting administrator and an AI or workflow channel before touching anything", async () => {
    const base = { container: null, tenantId: "ten_a", vendorId: null, requestId: "req_1", idempotencyKey: "k1k1k1k1" }
    const input = { return_id: "return_1", lines: [{ item_id: "ordli_1", received_quantity: 1, damaged_quantity: 0 }] }
    const cases: Array<[string, any]> = [
      ["api_client", { ...base, actor: { ...person("owner"), type: "api_client" }, channel: "mcp" }],
      ["device", { ...base, actor: { ...person("owner"), type: "device" }, channel: "device" }],
      ["acting", { ...base, actor: person("owner", { actingAs: { grantId: "g", tenantId: "ten_a" } }), channel: "app" }],
      ["sedra_ai", { ...base, actor: person("owner"), channel: "sedra_ai" }],
      ["workflow", { ...base, actor: person("owner"), channel: "workflow" }],
      ["mcp", { ...base, actor: person("owner"), channel: "mcp" }],
    ]
    for (const [label, ctx] of cases) await expect([label, await confirmReceipt(ctx, input as any).catch((e) => e.details?.reason)]).toEqual([label, "people_only"])
  })
})

describe("planReceipt: the quantity rules", () => {
  const items = [{ item_id: "a", quantity: 2, received_quantity: 0, damaged_quantity: 0 }, { item_id: "b", quantity: 1, received_quantity: 0, damaged_quantity: 0 }]
  const ret = { status: "requested", canceled_at: null }
  const reason = (fn: () => unknown) => { try { fn(); return "ok" } catch (e: any) { return e.details?.reason ?? e.code } }
  const L = (item_id: string, received_quantity: number, damaged_quantity = 0) => ({ item_id, received_quantity, damaged_quantity })

  it("accepts every line in full (received plus damaged), nothing else", () => {
    expect(reason(() => planReceipt(ret, items, false, [L("a", 1, 1), L("b", 1)]))).toBe("ok")
    expect(reason(() => planReceipt(ret, items, false, [L("a", 3), L("b", 1)]))).toBe("over_receipt")
    expect(reason(() => planReceipt(ret, items, false, [L("a", 1), L("b", 1)]))).toBe("partial_receipt_unsupported")
    expect(reason(() => planReceipt(ret, items, false, [L("a", 2)]))).toBe("partial_receipt_unsupported") // line b missing
    expect(reason(() => planReceipt(ret, items, false, [L("a", 2), L("a", 0, 2), L("b", 1)]))).toBe("duplicate_line")
    expect(reason(() => planReceipt(ret, items, false, [L("a", 2), L("zzz", 1)]))).toBe("not_found")
  })

  it("refuses a received, canceled, partially received or non-returnable return with a stable reason", () => {
    const done = items.map((i) => ({ ...i, received_quantity: i.quantity }))
    expect(reason(() => planReceipt({ status: "received", canceled_at: null }, done, false, [L("a", 2), L("b", 1)]))).toBe("already_received")
    expect(reason(() => planReceipt({ status: "canceled", canceled_at: "2026-12-23" }, items, false, [L("a", 2), L("b", 1)]))).toBe("return_canceled")
    expect(reason(() => planReceipt(ret, items, true, [L("a", 2), L("b", 1)]))).toBe("order_not_returnable")
    expect(reason(() => planReceipt({ status: "partially_received", canceled_at: null }, items, false, [L("a", 2), L("b", 1)]))).toBe("return_not_receivable")
    expect(reason(() => planReceipt({ status: "open", canceled_at: null }, items, false, [L("a", 2), L("b", 1)]))).toBe("return_not_receivable")
  })
})
