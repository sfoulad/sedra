jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import {
  OPEN_STATUSES, ROLE_FOR_KIND, STAFF_KEY, TRANSITIONS, customerView, fullRequests, matches, merchantView, requestSummary,
} from "../customer-requests"
import { redactStoreOrderBody } from "../store-order-redaction"
import { actionRefOf, prominenceOf, targetOf } from "../notification-meta"
import { specialistForNotification } from "../office"
import { withholdContact } from "../ai-disclosure"
import { describeCapability, getCapability } from "../capabilities"
import { approvalPresentation } from "../approval-kinds"

/** Customer request lifecycle: pure rules (storage, views, redaction, notification routing). */
describe("customer requests", () => {
  const legacy = { id: "creq_legacy01", kind: "cancel", reason: "Ordered by mistake", status: "requested", at: "2026-11-20T10:00:00.000Z" }
  const tracked = { id: "creq_tracked01", kind: "return", reason: "Wrong size", status: "in_review", at: "2026-11-21T10:00:00.000Z", updated_at: "2026-11-22T09:00:00.000Z" }
  const staff = {
    creq_tracked01: {
      assigned_to: "support",
      history: [
        { from: null, to: "requested", at: tracked.at, by: "customer", reason: null },
        { from: "requested", to: "in_review", at: tracked.updated_at, by: "user:user_staff_1", reason: null },
      ],
      notes: [{ id: "crn_1", at: tracked.updated_at, by: "user:user_staff_1", text: "Customer is a regular; check stock" }],
    },
  }
  const metadata = { customer_requests: [legacy, tracked], [STAFF_KEY]: staff, keep: "yes" }

  it("lifecycle: requested -> in_review -> accepted | declined -> resolved; open = requested, in_review, accepted", () => {
    expect(TRANSITIONS).toEqual({ requested: ["in_review", "accepted", "declined"], in_review: ["accepted", "declined"], accepted: ["resolved"], declined: ["resolved"], resolved: [] })
    expect(OPEN_STATUSES).toEqual(["requested", "in_review", "accepted"])
    expect(ROLE_FOR_KIND).toEqual({ cancel: "sales", return: "support" })
  })

  it("requests stored before tracking appear: requested, assigned by kind, history from the shopper's record", () => {
    const [a, b] = fullRequests(metadata)
    expect(a).toMatchObject({ id: legacy.id, status: "requested", legacy: true, staff: { assigned_to: "sales", notes: [], history: [{ from: null, to: "requested", at: legacy.at, by: "customer" }] } })
    expect(b).toMatchObject({ id: tracked.id, status: "in_review", legacy: false, staff: { assigned_to: "support" } })
    // Malformed values read as empty, unknown statuses as requested.
    expect(fullRequests({ customer_requests: { bogus: true } })).toEqual([])
    expect(fullRequests({ customer_requests: [{ ...legacy, status: "weird" }] })[0].status).toBe("requested")
  })

  it("the shopper view has status and times only: no staff ids, assignment, history or notes", () => {
    const v = customerView(fullRequests(metadata)[1])
    expect(v).toEqual({ id: tracked.id, kind: "return", status: "in_review", reason: "Wrong size", at: tracked.at, updated_at: tracked.updated_at, open: true, status_label: { en: "In review", ar: "قيد المراجعة" }, kind_label: { en: "Return", ar: "إرجاع" } })
    expect(JSON.stringify(v)).not.toMatch(/user_|crn_|support|regular/)
  })

  it("merchant view: assignee from specialist identity, history with actor and notes; vendor seats get neither", () => {
    const ids: any = [{ key: "support", specialist_id: "spc_x", name: { en: "Mimi", ar: "ميمي" }, role: { en: "Customer Support", ar: "دعم العملاء" } }]
    const r = fullRequests(metadata)[1]
    const v = merchantView(r, { id: "order_1", display_id: 7, status: "pending" }, ids)
    expect(v).toMatchObject({ order_id: "order_1", order_display_id: 7, status: "in_review", allowed_next: ["accepted", "declined"], assigned_to: { key: "support", specialist_id: "spc_x", display_name: "Mimi" } })
    expect(v.history[1]).toEqual({ from: "requested", to: "in_review", at: tracked.updated_at, actor: "user:user_staff_1", reason: null })
    expect(v.notes).toHaveLength(1)
    const vendor = merchantView(r, { id: "order_1" }, ids, { vendor: true })
    expect(vendor.notes).toEqual([])
    expect(JSON.stringify(vendor.history)).not.toContain("user_staff_1")
    // Without identities the role key stands in; for assistants the specialist's name is kept (business-owned).
    expect(merchantView(r, { id: "order_1" }, null).assigned_to).toMatchObject({ key: "support", display_name: "support" })
    expect(withholdContact({ requests: [v] }).requests[0].assigned_to.display_name).toBe("Mimi")
  })

  it("orders.list/get summary counts open requests", () => {
    const s = requestSummary(metadata, null)
    expect(s.open_customer_requests).toBe(2)
    expect(s.customer_requests.map((r) => [r.id, r.status, r.assigned_to.key])).toEqual([[legacy.id, "requested", "sales"], [tracked.id, "in_review", "support"]])
    expect(requestSummary({}, null)).toEqual({ customer_requests: [], open_customer_requests: 0 })
  })

  it("filters", () => {
    const [a, b] = fullRequests(metadata)
    expect(matches(a, { status: "open" }) && matches(b, { status: "open" })).toBe(true)
    expect(matches(b, { status: "closed" })).toBe(false)
    expect(matches(a, { kind: "return" })).toBe(false)
    expect(matches(b, { assigned_to: "support", status: "in_review" })).toBe(true)
  })

  it("store responses never carry the staff key, and request entries keep only shopper fields", () => {
    const sneaky = { ...tracked, assigned_by: "user:user_staff_1", internal: "secret" }
    const out = redactStoreOrderBody({ order: { id: "order_1", metadata: { ...metadata, customer_requests: [legacy, sneaky] } } })
    expect(out.order.metadata[STAFF_KEY]).toBeUndefined()
    expect(out.order.metadata.keep).toBe("yes")
    expect(out.order.metadata.customer_requests[1]).toEqual(tracked)
    expect(JSON.stringify(out)).not.toMatch(/user_staff_1|regular|secret/)
  })

  it("notification: target, action ref (requires action), sender by kind", () => {
    const d = { type: "customer_request", request_id: "creq_x1", order_id: "order_1", kind: "cancel" }
    expect(targetOf(d)).toEqual({ kind: "customer_request", id: "creq_x1" })
    expect(actionRefOf(d)).toBe("customer_request:creq_x1")
    expect(prominenceOf(d)).toEqual({ severity: "info", requires_action: true })
    expect(specialistForNotification(d)).toBe("sales")
    expect(specialistForNotification({ ...d, kind: "return" })).toBe("support")
  })

  it("capabilities: reads for everyone incl. vendor seats; update open to AI; decide is a person's decision (AI: proposal)", () => {
    const d = (n: string) => describeCapability(getCapability(n)!)
    expect(d("orders.customer_requests.list")).toMatchObject({ action: "read", min_role: "viewer", vendor_aware: true, requires_approval: false, returns_untrusted_content: true })
    expect(d("orders.customer_requests.get")).toMatchObject({ action: "read", vendor_aware: true })
    expect(d("orders.customer_requests.update")).toMatchObject({ action: "write", min_role: "operator", vendor_aware: false, requires_approval: false, human_only: false })
    expect(d("orders.customer_requests.decide")).toMatchObject({ action: "write", min_role: "manager", vendor_aware: false, requires_approval: true, approval_executes_as: "approver" })
    // MCP tools need strict object schemas (tools/list check S1), also for the refined update input.
    for (const n of ["list", "get", "update", "decide"]) {
      const sc = d(`orders.customer_requests.${n}`).input_schema
      expect([n, sc.type, sc.additionalProperties]).toEqual([n, "object", false])
    }
    expect(approvalPresentation({ capability: "orders.customer_requests.decide", tenant_id: "ten_1", input: { order_id: "order_1", request_id: "creq_x1" } })).toMatchObject({ kind: "config_change", target: { type: "order", id: "order_1" }, summary: { en: "Customer request: review the proposed decision" } })
  })
})
