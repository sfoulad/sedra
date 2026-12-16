jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { invoke } from "../pipeline"
import { FouladError, USER_MESSAGE, REASON_USER_MESSAGE } from "../errors"
import { BUSINESS_MEMORY_MODULE } from "../../../modules/business-memory"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

/**
 * A write to a suspended business is refused with reason business_suspended and its own user_message ("This business
 * is suspended..."), not the generic "You do not have permission to do this". Runs through the real pipeline.
 */
type Row = Record<string, any>
function container() {
  const audits: Row[] = []
  const tenants = [{ id: "ten_s", handle: "qa-sedra-app-1", status: "suspended" }]
  const c = {
    resolve: (k: string) => {
      if (k === TENANT_MODULE) return { listTenants: async (f: Row) => tenants.filter((t) => (f.id ? t.id === f.id : t.handle === f.handle)), retrieveTenant: async (id: string) => tenants.find((t) => t.id === id) }
      if (k === AGENT_GOVERNANCE_MODULE) return {
        createAuditLogs: async (d: Row) => { audits.push(d); return { id: `aud_${audits.length}`, ...d } },
        listIdempotencyRecords: async () => [],
        createIdempotencyRecords: async (d: Row) => d,
      }
      if (k === BUSINESS_MEMORY_MODULE) return { listWorkspaceSettings: async () => [] }
      if (k === "logger") return { warn() {}, error() {}, info() {} }
      return undefined
    },
  }
  return { c, audits }
}
const owner = { type: "user" as const, id: "user_owner", scopes: "*" as const, platformAdmin: false, memberships: { ten_s: "owner" } as any, context: "merchant" as const }

describe("suspended business: its own user_message", () => {
  it("a write is refused with reason business_suspended and the suspended-business message in English and Arabic", async () => {
    const { c } = container()
    const r: any = await invoke(c as any, owner as any, { capability: "office.personalisation.set", tenant: "ten_s", input: { specialists: {} }, idempotency_key: "suspended-test-1" }, { channel: "app" })
    expect(r.ok).toBe(false)
    expect(r.error).toMatchObject({ code: "forbidden", message: "Business is suspended; writes are disabled", details: { reason: "business_suspended" } })
    expect(r.error.user_message).toEqual(REASON_USER_MESSAGE.business_suspended)
    expect(r.error.user_message.en).toMatch(/^This business is suspended/)
    expect(r.error.user_message.ar).toMatch(/موقوف/)
    expect(r.error.user_message).not.toEqual(USER_MESSAGE.forbidden)
  })

  it("other errors keep their code's message; an unknown reason falls back to it", () => {
    expect(new FouladError("forbidden", "x").toJSON().user_message).toEqual(USER_MESSAGE.forbidden)
    expect(new FouladError("forbidden", "x", { reason: "missing_permission" }).toJSON().user_message).toEqual(USER_MESSAGE.forbidden)
    expect(new FouladError("forbidden", "x", { reason: "toString" }).toJSON().user_message).toEqual(USER_MESSAGE.forbidden)
    expect(new FouladError("conflict", "This business is not active", { reason: "business_suspended" }).toJSON().user_message).toEqual(REASON_USER_MESSAGE.business_suspended)
  })
})
