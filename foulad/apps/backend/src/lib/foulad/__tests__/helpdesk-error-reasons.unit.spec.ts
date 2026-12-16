import { NO_PLANS } from "./plan-fakes"
const assertOrder = jest.fn()
jest.mock("../scope", () => ({ TenantScope: { assertOrder: (...a: any[]) => assertOrder(...a) }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import "../capabilities"
import { getCapability } from "../registry"
import { invoke } from "../pipeline"
import { statusFor } from "../http"
import { FouladError } from "../errors"
import { TAGS, TAGS_MAX, createConversation, listConversations, normalTags, setHelpdeskSettings, writeMessage } from "../helpdesk"
import { MAX_NOTES, addRequestNote, transitionRequest } from "../customer-requests"
import type { Actor } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { HELPDESK_MODULE } from "../../../modules/helpdesk"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

const IDEM_REASON = "idem-reason-1"
const IDEM_DECIDE = "idem-decide-1"

/**
 * The details.reason values that docs/contracts/helpdesk.md and customer-requests.md list as "additional reasons":
 * each one is thrown on its documented path with its documented code and HTTP status, and reaches the client in
 * `error.details.reason` (FouladError.toJSON, the pipeline's error envelope and the app routes' statusFor).
 * Fakes only: no database, no network.
 */
const person: Actor = { type: "user", id: "user_1", scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } }
const tenant = { id: "ten_a", handle: "shop", status: "active", settings: {} }
const biz = (actor: Actor = person) => ({ party: "business", actor, tenantId: "ten_a", tenant }) as any

/** The HTTP status a client sees (app routes send FouladError.status; invoke results map through statusFor). */
const expectReason = async (p: Promise<unknown>, code: string, status: number, reason: string) => {
  const e: any = await p.then(() => null, (x) => x)
  expect(e).toBeInstanceOf(FouladError)
  expect([e.code, e.status, e.details?.reason]).toEqual([code, status, reason])
  expect(e.toJSON().details.reason).toBe(reason)
}

describe("helpdesk reasons: lib (the app routes, the capabilities and the customer routes call these)", () => {
  const c: any = { resolve: () => { throw new Error("no container needed before validation") } }

  it("invalid_kind: 400 invalid_input for a kind filter outside business_sedra, customer_business, all", async () => {
    await expectReason(listConversations(c, biz(), { kind: "everything" }), "invalid_input", 400, "invalid_kind")
  })
  it("invalid_ai_state: 400 invalid_input for an ai_state filter outside active, handoff_requested, paused (business viewers)", async () => {
    await expectReason(listConversations(c, biz(), { ai_state: "sleeping" }), "invalid_input", 400, "invalid_ai_state")
  })
  it("invalid_tag: 400 for an unknown tag filter and for tags that are not in the fixed list or not a list", async () => {
    await expectReason(listConversations(c, biz(), { tag: "not_a_tag" }), "invalid_input", 400, "invalid_tag")
    expect(() => normalTags("urgent")).toThrow(expect.objectContaining({ code: "invalid_input", status: 400, details: { reason: "invalid_tag" } }))
    expect(() => normalTags(["urgent", "made_up"])).toThrow(expect.objectContaining({ code: "invalid_input", status: 400, details: expect.objectContaining({ reason: "invalid_tag", allowed: Object.keys(TAGS) }) }))
    expect(normalTags(["urgent", "urgent"])).toEqual(["urgent"])
  })
  it("too_many_tags: 400 for more than 8 distinct tags", () => {
    const keys = Object.keys(TAGS)
    expect(TAGS_MAX).toBe(8)
    expect(keys.length).toBeGreaterThan(TAGS_MAX)
    expect(normalTags(keys.slice(0, 8))).toHaveLength(8)
    expect(() => normalTags(keys.slice(0, 9))).toThrow(expect.objectContaining({ code: "invalid_input", status: 400, details: { reason: "too_many_tags" } }))
  })
  it("invalid_updated_since: 400 for an updated_since that is not a time", async () => {
    await expectReason(listConversations(c, biz(), { updated_since: "yesterday-ish" }), "invalid_input", 400, "invalid_updated_since")
  })
  it("invalid_ai_mode: 400 for a settings ai value outside off, draft, auto", async () => {
    const cc: any = { resolve: (k: string) => (k === TENANT_MODULE ? { listTenants: async () => [tenant] } : null) }
    await expectReason(setHelpdeskSettings(cc, biz(), { ai: "robot" as any }), "invalid_input", 400, "invalid_ai_mode")
  })
  it("order_required: 400 when a business starts a customer_business conversation without naming an order", async () => {
    await expectReason(createConversation(c, biz(), { subject: "Hello", category: "other", text: "Hi", kind: "customer_business" } as any), "invalid_input", 400, "order_required")
  })
  it("no_customer: 422 unprocessable when the named order has no customer account", async () => {
    assertOrder.mockResolvedValueOnce({ id: "order_1", customer_id: null })
    await expectReason(createConversation(c, biz(), { subject: "Hello", category: "other", text: "Hi", kind: "customer_business", order_id: "order_12345678" } as any), "unprocessable", 422, "no_customer")
    expect(assertOrder).toHaveBeenCalledWith(c, "ten_a", "order_12345678")
  })
  it("already_sent: 422 unprocessable when an attachment already belongs to a sent message (writeMessage, human origin)", async () => {
    const att = { id: "hatt_1", uploaded_by: "user_1", uploader_party: "business", tenant_id: "ten_a", conversation_id: null, message_id: "hmsg_1", created_at: new Date() }
    const cc: any = { resolve: (k: string) => (k === HELPDESK_MODULE ? { listHelpdeskAttachments: async () => [att] } : k === Modules.USER ? { listUsers: async () => [] } : null) }
    await expectReason(writeMessage(cc, biz(), { id: "hconv_1" }, { text: "see file", visibility: "public", attachment_ids: ["hatt_1"] }), "unprocessable", 422, "already_sent")
  })
  it("an attachment of someone else's upload is not_found, not already_sent (no existence oracle)", async () => {
    const att = { id: "hatt_1", uploaded_by: "user_other", uploader_party: "business", tenant_id: "ten_a", message_id: "hmsg_1", created_at: new Date() }
    const cc: any = { resolve: (k: string) => (k === HELPDESK_MODULE ? { listHelpdeskAttachments: async () => [att] } : k === Modules.USER ? { listUsers: async () => [] } : null) }
    await expectReason(writeMessage(cc, biz(), { id: "hconv_1" }, { text: "x", visibility: "public", attachment_ids: ["hatt_1"] }), "unprocessable", 422, "not_found")
  })
})

describe("helpdesk reasons: which client path returns them (the capability's input schema answers first)", () => {
  const gov = () => ({
    createAuditLogs: jest.fn(async (r: any) => ({ id: "aud_1", ...r })),
    listIdempotencyRecords: jest.fn(async () => []),
    createIdempotencyRecords: jest.fn(async (r: any) => r),
    createApprovalRequests: jest.fn(),
  })
  const world = () => {
    const tenants = { listTenants: async () => [tenant], retrieveTenant: async (id: string) => ({ id, settings: {} }) }
    const raw = jest.fn(async () => ({ rows: [] }))
    return { raw, c: { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov(), foulad_business: NO_PLANS, [Modules.EVENT_BUS]: { emit: async () => undefined }, [ContainerRegistrationKeys.PG_CONNECTION]: { raw }, logger: { error: () => undefined } } as any)[k]) } }
  }
  const call = (capability: string, input: any, actor: Actor = person) => invoke(world().c as any, actor, { capability, tenant: "ten_a", input, idempotency_key: IDEM_REASON }, { channel: "app" })

  it("lib-only today: kind, ai_state, ai mode and the 9th tag are rejected by the input schema (400 invalid_input, validation tree, no details.reason)", async () => {
    const cases: Array<[string, any]> = [
      ["support.conversations.list", { kind: "everything" }],
      ["support.conversations.list", { ai_state: "sleeping" }],
      ["support.settings.set", { ai: "robot" }],
      ["support.conversations.update", { conversation_id: "hconv_123", tags: Object.keys(TAGS).slice(0, 9) }],
    ]
    for (const [cap, input] of cases) {
      const r: any = await call(cap, input)
      expect([cap, r.ok, r.error.code, statusFor(r)]).toEqual([cap, false, "invalid_input", 400])
      expect(r.error.details?.reason).toBeUndefined()
      expect(getCapability(cap)!.input.safeParse(input).success).toBe(false)
    }
  })

  it("invalid_tag (filter) and invalid_updated_since reach the client in error.details.reason through the capability pipeline", async () => {
    for (const [input, reason] of [[{ tag: "not_a_tag" }, "invalid_tag"], [{ updated_since: "yesterday-ish" }, "invalid_updated_since"]] as const) {
      const r: any = await call("support.conversations.list", input)
      expect([r.ok, r.error.code, statusFor(r), r.error.details.reason]).toEqual([false, "invalid_input", 400, reason])
    }
  })

  it("order_required reaches the client (400) through support.conversations.create", async () => {
    const r: any = await call("support.conversations.create", { kind: "customer_business", subject: "Hello", category: "other", text: "Hi" })
    expect([r.ok, r.error.code, statusFor(r), r.error.details.reason]).toEqual([false, "invalid_input", 400, "order_required"])
  })

  it("no_customer reaches the client as 422", async () => {
    assertOrder.mockResolvedValueOnce({ id: "order_1", customer_id: null })
    const r: any = await call("support.conversations.create", { kind: "customer_business", order_id: "order_12345678", subject: "Hello", category: "other", text: "Hi" })
    expect([r.ok, r.error.code, statusFor(r), r.error.details.reason]).toEqual([false, "unprocessable", 422, "no_customer"])
  })
})

describe("customer-request reasons", () => {
  const request = { id: "creq_note0001", kind: "return", reason: "Wrong size", status: "in_review", at: "2026-11-21T10:00:00.000Z" }
  const staffWith = (n: number) => ({ [request.id]: { assigned_to: "support", history: [], notes: Array.from({ length: n }, (_, i) => ({ id: `crn_${i}`, at: request.at, by: "user:u", text: "n" })) } })
  /** A pg fake for the order's metadata compare-and-swap: `winUpdate` false means somebody else always wrote first. */
  const pgFor = (notes: number, winUpdate: boolean) => {
    const raw = jest.fn(async (sql: string) => (/^\s*select/i.test(sql) ? { rows: [{ reqs: [request], staff: staffWith(notes) }] } : { rows: winUpdate ? [{ id: "order_1" }] : [] }))
    return { raw, c: { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? { raw } : k === "logger" ? { info() {}, warn() {} } : null) } as any }
  }
  const actor = { type: "user", id: "user_1" }

  it("note_limit: 409 conflict once a request holds 50 internal notes", async () => {
    expect(MAX_NOTES).toBe(50)
    await expectReason(addRequestNote(pgFor(50, true).c, "ten_a", actor, "order_1", request.id, "one more"), "conflict", 409, "note_limit")
  })
  it("concurrent_update: 409 conflict when the compare-and-swap loses every one of its 8 attempts", async () => {
    const { c, raw } = pgFor(0, false)
    await expectReason(transitionRequest(c, "ten_a", actor, "order_1", request.id, "accepted", null), "conflict", 409, "concurrent_update")
    expect(raw.mock.calls.filter(([s]) => /^\s*select/i.test(s as string))).toHaveLength(8)
  })
  it("person_required: 403 forbidden when anything but a signed-in person reaches the decide handler; AI callers get a proposal instead", async () => {
    const cap = getCapability("orders.customer_requests.decide")!
    expect(cap.humanApproval).toBe(true)
    const ctx: any = { actor: { type: "api_client", id: "apic_1" }, tenantId: "ten_a", vendorId: null, container: {} }
    await expectReason(cap.handler(ctx, { order_id: "order_12345678", request_id: request.id, decision: "accept", reason: "ok ok" } as any) as Promise<unknown>, "forbidden", 403, "person_required")
    // Through the pipeline an AI assistant never reaches the handler: it gets pending_approval and a person decides.
    const gv = { createAuditLogs: jest.fn(async (r: any) => r), listIdempotencyRecords: jest.fn(async () => []), createIdempotencyRecords: jest.fn(async (r: any) => r), createApprovalRequests: jest.fn(async (r: any) => ({ id: "apr_1", ...r })) }
    const tenants = { listTenants: async () => [tenant], retrieveTenant: async (id: string) => ({ id, settings: {} }) }
    const c: any = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gv, foulad_business: { ...NO_PLANS, listBusinessModules: async () => [{ module_id: "commerce.physical", status: "enabled" }] }, [Modules.EVENT_BUS]: { emit: async () => undefined }, logger: { error: () => undefined } } as any)[k]) }
    const ai: Actor = { type: "api_client", id: "apic_1", scopes: ["orders:write"], platformAdmin: false, memberships: { ten_a: "manager" } }
    const preview = jest.spyOn(cap, "preview").mockResolvedValue({ stubbed_preview: true })
    const r: any = await invoke(c, ai, { capability: "orders.customer_requests.decide", tenant: "ten_a", input: { order_id: "order_12345678", request_id: request.id, decision: "accept", reason: "ok ok" }, idempotency_key: IDEM_DECIDE }, { channel: "mcp" })
    preview.mockRestore()
    expect(r.status).toBe("pending_approval")
    expect(gv.createApprovalRequests).toHaveBeenCalledTimes(1)
  })
})
