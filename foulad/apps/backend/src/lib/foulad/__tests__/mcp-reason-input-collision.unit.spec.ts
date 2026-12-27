import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => [], stockLocationIds: async () => [] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../push", () => ({ notifyUsers: jest.fn(async () => ({ sent: 0 })) }))
jest.mock("../permissions", () => ({ ...jest.requireActual("../permissions"), hasPermission: () => true }))
jest.mock("../business-policy-gate", () => ({ policyGate: async () => null }))
jest.mock("../rate-limit", () => ({ rateLimit: () => ({ allowed: true, retryAfterMs: 0 }) }))
import path from "path"
import { listCapabilities } from "../capabilities"
import { describeCapability, getCapability, resolveInputAliases } from "../registry"
import { invoke } from "../pipeline"
import { MODULES } from "../business-modules"
import { ALL_SCOPES, type Actor } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

// Loaded by path at run time (not an import) so the backend tsc project does not compile the gateway's sources.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { toMcpTool, toInvokeBody } = require(path.join(__dirname, "../../../../../mcp-gateway/src/tools.ts")) as any

/**
 * Capability inputs that carry a reason, through the gateway's own argument handling and Core's pipeline.
 *
 * Three meanings stay apart: (a) the reason kept with the record (the capability input, offered over MCP under a specific
 * name), (b) audit metadata, (c) the request-level reason the gateway forwards for the person who approves. Each row below
 * is one capability and fails on its own.
 */
const ULID = "01HZX3N5Q8R2T4V6W8Y0A2C4E6"
const BUSINESS = "Business reason kept with the record"
const APPROVER = "Request reason shown to the approver"

type Row = { name: string; alias: string; required: boolean; other: Record<string, unknown>; value?: string }
const ROWS: Row[] = [
  { name: "orders.cancel", alias: "cancellation_reason", required: true, other: { order_id: "order_12345678" } },
  { name: "orders.customer_requests.decide", alias: "decision_reason", required: true, other: { order_id: "order_12345678", request_id: "creq_ab12cd", decision: "decline" } },
  { name: "bookings.cancel_request", alias: "cancellation_reason", required: true, other: { id: `bkg_${ULID}` } },
  { name: "payments.reverse", alias: "reversal_reason", required: true, other: { record_id: "rec_12345678" } },
  { name: "finance.bank.allocation.correct", alias: "correction_reason", required: true, other: { allocation_id: "alc_0123456789abcdef01234567", items: [{ event_id: "ord_12345678:invoiced", amount: "10.000" }] } },
  { name: "finance.bank.allocation.reverse", alias: "reversal_reason", required: true, other: { allocation_id: "alc_0123456789abcdef01234567" } },
  { name: "memory.entries.archive", alias: "archive_reason", required: true, other: { id: "mem_12345678", if_version: 1 } },
  { name: "campaigns.cancel", alias: "cancellation_reason", required: true, other: { id: "cmp_12345678" } },
  { name: "support.conversations.escalate", alias: "escalation_reason", required: true, other: { conversation_id: "conv_12345678" } },
  { name: "approvals.revise", alias: "revision_reason", required: false, other: { approval_id: "apr_12345678", input: {} } },
  { name: "marketplace.vendors.set_status", alias: "status_reason", required: false, other: { vendor_id: "ven_12345678", status: "suspended" } },
  { name: "bookings.exceptions.add", alias: "exception_reason", required: false, other: { owner_type: "location", owner_id: "loc_12345678", kind: "holiday", starts_at: "2027-01-10T08:00:00.000Z", ends_at: "2027-01-11T08:00:00.000Z" } },
  { name: "finance.expenses.update", alias: "correction_reason", required: false, other: { id: "exp_12345678", amount: 4 } },
  { name: "finance.expenses.delete", alias: "deletion_reason", required: false, other: { id: "exp_12345678" } },
  { name: "finance.purchases.return", alias: "return_reason", required: false, other: { date: "2027-01-10", purchase_event_id: "pur_12345678:invoiced", lines: [{ sku: "SKU-1", qty: "1" }] } },
  { name: "finance.quotations.lost", alias: "lost_reason", required: false, other: { id: "quo_0123456789abcdef0123" } },
  { name: "customers.relationship.set", alias: "reason_code", required: false, value: "customer_request", other: { customer_id: "cus_12345678", status: "blocked" } },
  { name: "customers.kind.set", alias: "classification_reason", required: false, other: { customer_id: "cus_12345678", kind: "both" } },
  { name: "support.conversations.update", alias: "update_reason", required: false, other: { conversation_id: "conv_12345678", status: "resolved" } },
]

const valueOf = (r: Row) => r.value ?? BUSINESS
const descriptorOf = (name: string) => ({ ...describeCapability(getCapability(name)!), usable: true }) as any
const argsOf = (r: Row, withApprover: boolean) => ({ ...r.other, [r.alias]: valueOf(r), idempotency_key: "idem-12345678", tenant: "shop-a", ...(withApprover ? { reason: APPROVER } : {}) })

/** In-memory container with one business, recording what the pipeline stores. */
function container() {
  const tenants: any[] = [{ id: "ten_a", handle: "shop-a", name: "Shop A", status: "active", settings: {} }]
  const approvals: any[] = []
  const match = (r: any, f: any) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
  const tm = { listTenants: async (f: any) => tenants.filter((t) => match(t, f)), retrieveTenant: async (id: string) => tenants.find((t) => t.id === id), listTenantMembers: async () => [] }
  const gov = {
    createAuditLogs: async () => ({ id: "aud_1" }),
    listIdempotencyRecords: async () => [],
    createIdempotencyRecords: async (d: any) => d,
    createApprovalRequests: async (d: any) => { const a = { id: `apr_${approvals.length + 1}`, status: "pending", ...d }; approvals.push(a); return a },
    listApprovalRequests: async (f: any) => approvals.filter((a) => match(a, f)),
  }
  const c = { resolve: (k: string) => (k === TENANT_MODULE ? tm : k === AGENT_GOVERNANCE_MODULE ? gov : k === "foulad_business" ? { ...NO_PLANS, listEntitlementOverrides: async () => [...MODULES.map((m) => ({ key: `modules.${m.id}`, value: true, reason: "test", expires_at: null })), { key: "features.ai_integrations", value: true, reason: "test", expires_at: null }], listBusinessModules: async () => MODULES.map((m) => ({ module_id: m.id, status: "enabled" })) } : k === "logger" ? { warn() {}, error() {}, info() {} } : undefined) }
  return { c, approvals }
}
/** Replaces what runs after validation (handler, preview, approval binding) so a test sees only what the pipeline hands over. */
function stubAfterValidation(name: string, seen: any[]) {
  const cap: any = getCapability(name)!
  const saved = { handler: cap.handler, preview: cap.preview, approvalBinding: cap.approvalBinding, bindProposal: cap.bindProposal }
  Object.assign(cap, { handler: async (_ctx: any, i: any) => { seen.push(i); return {} }, preview: cap.preview ? async () => ({}) : undefined, approvalBinding: undefined, bindProposal: undefined })
  return () => Object.assign(cap, saved)
}
const assistant: Actor = { type: "api_client", id: "apic_reason_owner", scopes: [...ALL_SCOPES] as any, platformAdmin: false, memberships: { ten_a: "owner" } }

describe("capability reason inputs are passed through the gateway", () => {
  it("covers exactly the capabilities that declare an input alias for reason", () => {
    const declared = (listCapabilities() as any[]).filter((c) => c.inputAliases && Object.values(c.inputAliases).includes("reason")).map((c) => c.name).sort()
    expect(ROWS.map((r) => r.name).sort()).toEqual(declared)
  })

  describe.each(ROWS)("$name", (r) => {
    const cap = () => getCapability(r.name)!

    it(`offers ${r.alias} as the tool input, with the limits of the capability's own field`, () => {
      const d = descriptorOf(r.name)
      const tool = toMcpTool(d)
      const own = d.input_schema.properties.reason
      expect(d.input_aliases).toEqual({ [r.alias]: "reason" })
      expect(tool.inputSchema.properties[r.alias]).toMatchObject({ ...(own.type ? { type: own.type } : {}), ...(own.maxLength ? { maxLength: own.maxLength } : {}), ...(own.minLength ? { minLength: own.minLength } : {}), ...(own.enum ? { enum: own.enum } : {}) })
      expect(!!tool.inputSchema.required?.includes(r.alias)).toBe(r.required)
      expect(d.input_schema.required?.includes("reason") ?? false).toBe(r.required)
      expect(tool.inputSchema.additionalProperties).toBe(false)
    })

    it("sends the business reason inside input and the request reason beside it", () => {
      const d = descriptorOf(r.name)
      const body = toInvokeBody(d, argsOf(r, true), null)
      expect(body.input[r.alias]).toBe(valueOf(r))
      expect(body.input.reason).toBeUndefined()
      expect(body.reason).toBe(APPROVER)
      const without = toInvokeBody(d, argsOf(r, false), null)
      expect(without.reason).toBeUndefined()
      expect(without.input[r.alias]).toBe(valueOf(r))
    })

    it("is accepted by the capability's own strict schema and received under the key the handler reads", () => {
      const body = toInvokeBody(descriptorOf(r.name), argsOf(r, true), null)
      const { input, conflict } = resolveInputAliases(cap(), body.input)
      expect(conflict).toBeNull()
      const parsed = cap().input.safeParse(input)
      expect(parsed.error?.issues).toBeUndefined()
      expect((parsed.data as any).reason).toBe(valueOf(r))
      expect((parsed.data as any)[r.alias]).toBeUndefined()
      // Parsing the parsed input again (a stored approval replayed at execution) gives the same input.
      expect(cap().input.safeParse(resolveInputAliases(cap(), parsed.data).input).data).toEqual(parsed.data)
    })

    it("still accepts the key itself where existing callers send it, and refuses two different values", () => {
      const legacy = { ...r.other, reason: valueOf(r) }
      expect((cap().input.safeParse(resolveInputAliases(cap(), legacy).input).data as any).reason).toBe(valueOf(r))
      expect(resolveInputAliases(cap(), { ...legacy, [r.alias]: "something else" }).conflict).toBe(r.alias)
      expect(cap().input.safeParse(resolveInputAliases(cap(), { ...legacy, [r.alias]: "something else" }).input).success).toBe(false)
      expect(resolveInputAliases(cap(), { ...legacy, [r.alias]: valueOf(r) }).conflict).toBeNull()
    })

    it("through the pipeline: the handler or the stored proposal gets the business reason, the approval keeps the request reason", async () => {
      const { c, approvals } = container()
      const seen: any[] = []
      const restore = stubAfterValidation(r.name, seen)
      try {
        const body = toInvokeBody(descriptorOf(r.name), argsOf(r, true), "shop-a")
        const res: any = await invoke(c, assistant, { capability: r.name, tenant: body.tenant, input: body.input, idempotency_key: body.idempotency_key, reason: body.reason }, { channel: "mcp" })
        expect([r.name, res.error?.code, res.error?.details?.reason]).toEqual([r.name, undefined, undefined])
        if (res.status === "pending_approval") {
          expect(approvals).toHaveLength(1)
          expect(approvals[0].input.reason).toBe(valueOf(r))
          expect(approvals[0].reason).toBe(APPROVER)
          expect(seen).toHaveLength(0)
        } else {
          expect(seen).toHaveLength(1)
          expect(seen[0].reason).toBe(valueOf(r))
        }
      } finally {
        restore()
      }
    })

    it("a call without the record's reason never fills it from the approval reason", async () => {
      const { c, approvals } = container()
      const seen: any[] = []
      const restore = stubAfterValidation(r.name, seen)
      try {
        const base: any = argsOf(r, false)
        delete base[r.alias]
        const body = toInvokeBody(descriptorOf(r.name), { ...base, reason: APPROVER }, "shop-a")
        const res: any = await invoke(c, assistant, { capability: r.name, tenant: body.tenant, input: body.input, idempotency_key: body.idempotency_key, reason: body.reason }, { channel: "mcp" })
        if (r.required) expect(res.error?.code).toBe("invalid_input")
        for (const a of approvals) expect(a.input.reason).not.toBe(APPROVER)
        for (const i of seen) expect(i.reason).not.toBe(APPROVER)
      } finally {
        restore()
      }
    })
  })

  describe("the 9 capabilities whose reason is required", () => {
    it.each(ROWS.filter((r) => r.required))("$name: a required reason from the assistant now passes validation (it failed as invalid_input before)", async (r) => {
      const { c } = container()
      const restore = stubAfterValidation(r.name, [])
      try {
        // The old gateway behaviour: reason is taken out of the arguments and the input arrives without it.
        const before: any = await invoke(c, assistant, { capability: r.name, tenant: "shop-a", input: r.other, idempotency_key: "idem-before-1", reason: BUSINESS }, { channel: "mcp" })
        expect(before.error?.code).toBe("invalid_input")
        const body = toInvokeBody(descriptorOf(r.name), argsOf(r, false), "shop-a")
        const after: any = await invoke(c, assistant, { capability: r.name, tenant: body.tenant, input: body.input, idempotency_key: body.idempotency_key }, { channel: "mcp" })
        expect(after.error).toBeUndefined()
        expect(after.ok).toBe(true)
      } finally {
        restore()
      }
    })
  })

  describe("approvals.revise", () => {
    it("a corrected proposal keeps the record's reason in its input and the revision reason as the request reason", async () => {
      const { c, approvals } = container()
      const restore = stubAfterValidation("orders.cancel", [])
      try {
        // approval-revisions.ts re-proposes through the pipeline exactly like this: the corrected input as sent by the assistant,
        // the revision reason as the request reason.
        const res: any = await invoke(c, assistant, { capability: "orders.cancel", tenant: "shop-a", input: { order_id: "order_12345678", cancellation_reason: BUSINESS }, idempotency_key: "revise:apr_0", reason: APPROVER }, { channel: "mcp", mustPropose: { revisionOf: "apr_0", round: 1 } } as any)
        expect([res.error?.code, res.status]).toEqual([undefined, "pending_approval"])
        expect(approvals).toHaveLength(1)
        expect(approvals[0].input.reason).toBe(BUSINESS)
        expect(approvals[0].input.cancellation_reason).toBeUndefined()
        expect(approvals[0].reason).toBe(APPROVER)
      } finally {
        restore()
      }
    })

    it("describes its own reason as the request reason shown to the person who decides", () => {
      const tool = toMcpTool(descriptorOf("approvals.revise"))
      expect(tool.inputSchema.properties.revision_reason.description).toMatch(/person who decides/)
      expect(tool.inputSchema.properties.revision_reason.description).not.toMatch(/kept with the record/)
    })
  })

  describe("finance.opening_receivables.import", () => {
    const name = "finance.opening_receivables.import"
    it("offers the gateway's dry_run once and the capability's own dry_run is not offered a second time", () => {
      const d = descriptorOf(name)
      expect(d.gateway_inputs).toEqual(["dry_run"])
      const tool = toMcpTool(d)
      expect(Object.keys(tool.inputSchema.properties)).toEqual(expect.arrayContaining(["dry_run", "limit", "order_ids"]))
      expect(tool.inputSchema.properties.dry_run.description).toMatch(/Preview the change/)
    })
    it("the gateway's dry_run reaches the pipeline as the request-level dry run, which is the capability's preview", async () => {
      const body = toInvokeBody(descriptorOf(name), { dry_run: true, limit: 5, idempotency_key: "idem-12345678", tenant: "shop-a" }, null)
      expect(body.dry_run).toBe(true)
      expect(body.input).toEqual({ limit: 5 })
      const cap = getCapability(name)!
      expect(typeof cap.preview).toBe("function")
    })
    it("the key itself stays accepted for existing callers", () => {
      expect(getCapability(name)!.input.safeParse({ dry_run: true }).success).toBe(true)
    })
  })
})
