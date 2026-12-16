import { ErpStateError, resumeErpBusiness, suspendErpBusiness } from "../erp/business"

/** A tiny in-memory ERP business service: just enough for the state machine. */
function world(row: any) {
  const state = { row: { id: "erpb_1", tenant_id: "ten_1", erp_business_id: "b_1", erp_company: null, erp_step: null, last_error_reason: null, ...row } }
  const svc = {
    listErpBusinesses: async () => [state.row],
    createErpBusinesses: async (d: any) => Object.assign(state.row, d),
    updateErpBusinesses: async (u: any) => Object.assign(state.row, u),
  }
  return { state, c: { resolve: () => svc } }
}

describe("HQ accounting suspend and resume", () => {
  it.each(["requested", "provisioning", "ready", "failed"])("suspends a %s ledger", async (from) => {
    const w = world({ state: from })
    const r = await suspendErpBusiness(w.c, "ten_1", "support case")
    expect(r.state).toBe("suspended")
  })
  it("resumes a ledger that exists at ERP to ready", async () => {
    const w = world({ state: "suspended", erp_company: "Acme" })
    expect((await resumeErpBusiness(w.c, "ten_1")).state).toBe("ready")
  })
  it("returns a ledger that never started to the queue", async () => {
    const w = world({ state: "suspended" })
    expect((await resumeErpBusiness(w.c, "ten_1")).state).toBe("requested")
  })
  it("refuses to resume something that is not suspended", async () => {
    const w = world({ state: "ready" })
    await expect(resumeErpBusiness(w.c, "ten_1")).rejects.toBeInstanceOf(ErpStateError)
  })
})
