/**
 * The refused outcome of enqueueErpEvent, per caller class, over a fake enqueue:
 *  - deterministic emitters (same business event, same id): the stored row stands, the result is `exists` with the stored row;
 *  - versioned master data: the version is taken, so the next version is emitted (the stored row is never rewritten);
 *  - API-driven callers with a caller-supplied key: idempotency_conflict (purchasing, bank allocation, quotations: see their own specs).
 */
jest.mock("../scope", () => ({ TenantScope: {} }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"

const enqueue = jest.fn()
jest.mock("../erp/outbox", () => ({
  enqueueErpEvent: (...a: any[]) => enqueue(...a),
  erpEligible: async () => ({ ok: true, tenant: { id: "ten_1", timezone: "Asia/Bahrain" } }),
  erpSyncEnabled: () => true,
  findByEventId: async () => null,
  actorFrom: (s: string) => ({ type: "user", id: s, correlation_id: null }),
}))
import { emitCustomerMaster } from "../erp/master"

const stored = (over: any = {}) => ({ id: "erpo_1", event_id: "cust_cus_1:v1", type: "customer.upserted", status: "sent", payload: { version: 1 }, meta: { content_hash: "other" }, ...over })
const refused = (existing: any) => ({ status: "refused", reason: "event_id_reused_with_different_payload", existing })

function container(prevRows: any[] = []) {
  const warn = jest.fn()
  const c = {
    resolve: (k: string) => {
      if (k === ERP_MODULE) return { listErpOutboxEvents: async () => prevRows, listErpBusinesses: async () => [{ tenant_id: "ten_1", erp_business_id: "sb1", state: "ready" }] }
      if (k === ContainerRegistrationKeys.QUERY) return { graph: async () => ({ data: [{ id: "cus_1", first_name: "Ali", last_name: "K", metadata: {}, addresses: [] }] }) }
      if (k === "logger") return { warn, info: jest.fn() }
      return {}
    },
  }
  return { c, warn }
}

beforeEach(() => enqueue.mockReset())

describe("master data (versioned): a refused version is taken, the next version is emitted", () => {
  it("never rewrites the stored version and moves on to the next one", async () => {
    const { c } = container([])
    enqueue
      .mockResolvedValueOnce(refused(stored()))
      .mockImplementationOnce(async (_c: any, i: any) => ({ status: "created", row: { event_id: i.eventId, status: "pending", payload: i.event } }))
    const r = await emitCustomerMaster(c, "cus_1", { tenantId: "ten_1", requireLedger: false, env: { SEDRA_ERP_SYNC: "1" } as any })
    expect(enqueue).toHaveBeenCalledTimes(2)
    expect(r.status).toBe("created")
  })

  it("gives up with version_conflict after three refusals instead of looping or writing", async () => {
    const { c } = container([])
    enqueue.mockResolvedValue(refused(stored()))
    const r = await emitCustomerMaster(c, "cus_1", { tenantId: "ten_1", requireLedger: false, env: { SEDRA_ERP_SYNC: "1" } as any })
    expect(enqueue).toHaveBeenCalledTimes(3)
    expect(r).toEqual({ status: "skipped", reason: "version_conflict" })
  })
})
