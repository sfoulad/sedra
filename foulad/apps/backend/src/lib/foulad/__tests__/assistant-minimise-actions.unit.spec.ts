import { NO_PLANS } from "./plan-fakes"
const reconcile = jest.fn()
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../workforce/actions", () => ({ ...jest.requireActual("../workforce/actions"), reconcile: (...a: any[]) => reconcile(...a) }))
import "../capabilities"
import { invoke } from "../pipeline"
import { ALL_SCOPES, type Actor, type Scope } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

/** workforce.actions.get: the preview and the stored output of a prepared action never reach an assistant. */
const SECRET = ["Fatima Ali", "+97333000000", "220000000000003", "Pays late, call the owner"]
const row = (capability: string) => ({
  id: "wfa_0000001", kind: "follow_up", status: "executed", capability, input: { customer_id: "cus_1", notes: SECRET[3] },
  label: { en: "Note the follow-up", ar: "سجّل المتابعة" },
  preview: { en: `Records a note for ${SECRET[0]} (${SECRET[1]}, VAT ${SECRET[2]}): ${SECRET[3]}`, ar: SECRET[0] },
  result: { status: "success", audit_id: "aud_9", output: { customer: { first_name: SECRET[0], phone: SECRET[1] }, classification: { business: { vat_number: SECRET[2] } }, relationship: { notes: SECRET[3] } } },
})

const container = () => {
  const gov = { createAuditLogs: async () => ({ id: "aud_1" }), listIdempotencyRecords: async () => [], createIdempotencyRecords: async () => ({}) }
  const tenants = { listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings: {}, mode: "single" }], retrieveTenant: async () => ({ id: "ten_a", settings: {} }), listPlans: NO_PLANS.listPlans }
  return { resolve: (k: string) => (k === AGENT_GOVERNANCE_MODULE ? gov : k === TENANT_MODULE ? tenants : k === "logger" ? console : { ...NO_PLANS, listBusinessModules: async () => [], listTenantModules: async () => [] }) } as any
}
let n = 0
const actor = (type: string, role: string, scopes: Scope[] | "*"): Actor => ({ type: type as any, id: `${type}_${role}_${++n}`, scopes, platformAdmin: false, memberships: { ten_a: role as any } })
const get = (a: Actor) => invoke(container(), a, { capability: "workforce.actions.get", tenant: "ten_a", input: { ids: ["wfa_0000001"] } }, { channel: a.type === "user" ? "app" : "mcp" })

describe.each(["customers.notes.update", "support.messages.send", "orders.ready"])("a prepared %s action", (capability) => {
  beforeEach(() => reconcile.mockImplementation(async () => [row(capability)]))

  it("gives an assistant the state only, in any role and with any connection permission", async () => {
    let answered = 0
    for (const type of ["api_client", "sedra_ai"]) for (const role of ["viewer", "operator", "manager", "owner"]) for (const scopes of ["*", ALL_SCOPES as unknown as Scope[], ["operations:read"] as Scope[]] as const) {
      const r = await get(actor(type, role, scopes as Scope[] | "*"))
      for (const s of SECRET) expect(JSON.stringify(r)).not.toContain(s)
      if (!r.ok) continue
      answered++
      const [a] = (r.data as any).actions
      expect(a).toMatchObject({ id: "wfa_0000001", state: "executed", capability, preview: null, has_preview: true, result: { status: "success", audit_id: "aud_9", has_output: true } })
    }
    expect(answered).toBeGreaterThan(0)
  })

  it("is unchanged for a person", async () => {
    const r = await get(actor("user", "owner", "*"))
    const [a] = (r.data as any).actions
    expect(a.preview).toEqual(row(capability).preview)
    expect(a.result).toEqual(row(capability).result)
  })
})
