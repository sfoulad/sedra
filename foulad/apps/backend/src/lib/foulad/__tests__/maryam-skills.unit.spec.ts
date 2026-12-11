jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { assertLeastPrivilege, getSkill, specialistActor } from "../workforce"
import { resolveParams } from "../workforce/params"
import { defaultFor, SAFE_INTERNAL_WRITES } from "../workforce/defaults"
import { isKnownTarget } from "../workforce/targets"
import { applyEdits, editableOf } from "../workforce/actions"
import { getCapability } from "../registry"
import { factsOf, summarize } from "../workforce/support-metrics"
import { localWeekday } from "../workforce/skills/support-weekly-briefing"
import { refundAction } from "../workforce/skills/support-return-refund-backlog"

const AR = /[؀-ۿ]/
const now = new Date("2026-12-10T10:00:00Z")
const tenant = { id: "ten_1", name: "Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }
export const MARYAM = ["support.unanswered_conversations", "support.unresolved_ageing", "support.repeat_contact", "support.complaint_patterns", "support.escalation_candidates", "support.escalation_followup", "support.return_refund_backlog", "support.resolution_ready", "support.service_quality", "support.weekly_briefing"]
/** Capabilities a Maryam skill must never declare: they exist only as prepared actions a person runs. */
const NEVER_DECLARED = ["support.messages.send", "support.drafts.send", "support.drafts.discard", "support.conversations.update", "support.conversations.escalate", "support.conversations.create", "support.settings.set", "support.ai.set", "support.conversations.triage", "orders.refund", "orders.customer_requests.decide", "orders.customer_requests.update", "payments.refund_record", "orders.cancel"]
const hoursAgo = (h: number) => new Date(now.getTime() - h * 36e5).toISOString()

function conv(id: string, o: any = {}) {
  return {
    id, kind: "customer_business", subject: "SECRET SUBJECT", status: "open", category: { id: "delivery", label: { en: "Delivery", ar: "التوصيل" } }, priority: "normal", escalated: false,
    parties: [{ type: "customer", id: o.customer ?? "cus_1", display_name: "Private Name" }], assignee: null, tags: (o.tags ?? []).map((t: string) => ({ id: t })), ai_state: null, ai_reason: null, escalation: null, suggestion: null,
    links: { order_id: o.order ?? null, customer_request_id: null }, created_at: hoursAgo(o.age ?? 30), updated_at: hoursAgo(1), last_message_at: hoursAgo(o.wait ?? 10), last_message_preview: "SECRET TEXT",
    message_count: 3, last_customer_message_at: hoursAgo(o.wait ?? 10), last_business_reply_at: null, status_changed_at: hoursAgo(o.age ?? 30), ...o.over,
  }
}
function fake(key: string, o: { caps?: Record<string, any>; params?: Record<string, any> } = {}) {
  const skill = getSkill(key)!
  const calls: any[] = [], notified: any[] = []
  const answer = (cap: string, input: any) => { const a = o.caps?.[cap]; return typeof a === "function" ? a(input) : a }
  const ctx: any = {
    now, tenant, tenantId: "ten_1", params: resolveParams(skill, o.params ?? {}), run: { id: "run_1", dry_run: false }, openedAt: async () => new Map(),
    call: async (cap: string, input: any) => { calls.push({ cap, input }); return answer(cap, input) },
    tryCall: async (cap: string, input: any) => { calls.push({ cap, input }); const r = answer(cap, input); return r === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: r } },
    notify: async (n: any, to: string, d: any) => { notified.push({ n, to, d }); return 1 },
  }
  return { ctx, skill, calls, notified }
}
const list = (rows: any[], next: string | null = null) => ({ conversations: rows, next_cursor: next })
const order = (o: any = {}) => ({ id: "ord_1", display_id: 1001, status: "pending", fulfillment_status: "shipped", payment_status: "captured", currency_code: "bhd", paid_total: 20, refunded_total: 0, fulfillments: [], items_detail: [{ title: "Oud Oil" }], ...o })
const adviceOf = (b: any) => b.data.advice
const capsOf = (b: any) => adviceOf(b).prepared.map((p: any) => p.capability)

describe("Maryam: registration, least privilege and privacy", () => {
  it("ten safe, default-on, bilingual skills of specialist support that declare only reads", () => {
    expect(MARYAM).toHaveLength(10)
    for (const k of MARYAM) {
      const s = getSkill(k)!
      expect(s).toBeDefined()
      expect(s.specialist).toBe("support")
      expect(() => assertLeastPrivilege(s)).not.toThrow()
      expect(defaultFor(k)).toMatchObject({ classification: "safe", default: "on" })
      expect(defaultFor(k)!.reason).toMatch(/Internal and deterministic/)
      expect(s.title.ar).toMatch(AR)
      expect(s.description.ar).toMatch(AR)
      expect(s.covers).toEqual([`${k}@1`])
      expect(specialistActor("ten_1", s).platformAdmin).toBe(false)
      for (const c of s.capabilities) { expect(NEVER_DECLARED).not.toContain(c); expect(getCapability(c)!.action === "read" || (SAFE_INTERNAL_WRITES as readonly string[]).includes(c)).toBe(true) }
      for (const p of Object.values(s.params)) { expect(p.label.ar).toMatch(AR); expect(p.help.ar).toMatch(AR) }
    }
  })
  it("never carries a name, a subject or message text into a notice or the stored data", async () => {
    const rows = [conv("cnv_1", { wait: 50, order: "ord_1", tags: ["complaint"], over: { priority: "urgent" } })]
    for (const k of ["support.unanswered_conversations", "support.escalation_candidates"]) {
      const { ctx, skill } = fake(k, { caps: { "support.conversations.list": list(rows), "orders.get": order() } })
      const ev = await skill.evaluate!(ctx)
      expect(ev.breaches.length).toBeGreaterThan(0)
      expect(JSON.stringify(ev.breaches)).not.toMatch(/SECRET|Private Name/)
      const n = skill.notice!(ctx, "opened", ev.breaches.map((b: any) => ({ data: b.data })))!
      expect(JSON.stringify(n)).not.toMatch(/SECRET|Private Name/)
    }
  })
})

describe("support.unanswered_conversations", () => {
  it("is silent when the helpdesk cannot be read, and for answered or recent conversations", async () => {
    expect((await fake("support.unanswered_conversations").skill.evaluate!(fake("support.unanswered_conversations").ctx)).breaches).toEqual([])
    const rows = [conv("cnv_recent", { wait: 1 }), conv("cnv_answered", { wait: 20, over: { last_business_reply_at: hoursAgo(5) } }), conv("cnv_escalated", { wait: 30, over: { escalated: true } })]
    const { ctx, skill } = fake("support.unanswered_conversations", { caps: { "support.conversations.list": list(rows) } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
  it("flags a waiting customer with an editable reply and taking it, in the order of age, and never sends", async () => {
    const rows = [conv("cnv_a", { wait: 6, order: "ord_1" }), conv("cnv_b", { wait: 30 })]
    const { ctx, skill, calls } = fake("support.unanswered_conversations", { caps: { "support.conversations.list": list(rows), "orders.get": order() } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key)).toEqual(["support.unanswered:cnv_b", "support.unanswered:cnv_a"])
    expect(ev.breaches[0].severity).toBe("critical")
    expect(ev.breaches[1].severity).toBe("warning")
    const [reply, take] = adviceOf(ev.breaches[1]).prepared
    expect(reply).toMatchObject({ capability: "support.messages.send", requires_approval: false, input: { conversation_id: "cnv_a", visibility: "public" } })
    expect(reply.input.text).toMatch(/Shop/)
    expect(reply.input.text).toMatch(AR)
    expect(take).toMatchObject({ capability: "support.conversations.update", input: { assignee: "me" } })
    expect(editableOf(reply.capability, reply.input).map((e: any) => e.field)).toEqual(["text"])
    expect(adviceOf(ev.breaches[1]).supporting.map((f: any) => f.value)).toContain("#1001")
    expect(calls.every((c) => ["support.conversations.list", "orders.get"].includes(c.cap))).toBe(true)
    expect(ev.breaches[1].escalations![0]).toMatchObject({ level: 1, to: "owners" })
  })
  it("a longer wait changes the reply to an apology and an assigned conversation offers no take action", async () => {
    const rows = [conv("cnv_c", { wait: 40, over: { assignee: { type: "person", id: "u1" } } })]
    const { ctx, skill } = fake("support.unanswered_conversations", { caps: { "support.conversations.list": list(rows) } })
    const b = (await skill.evaluate!(ctx)).breaches[0]
    expect(adviceOf(b).prepared).toHaveLength(1)
    expect(adviceOf(b).prepared[0].input.text).toMatch(/sorry for the delay/)
  })
  it("mentions a suggested reply that is already waiting", async () => {
    const rows = [conv("cnv_d", { wait: 6, over: { suggestion: { draft_message_id: "msg_1", at: hoursAgo(5) } } })]
    const { ctx, skill } = fake("support.unanswered_conversations", { caps: { "support.conversations.list": list(rows) } })
    expect(adviceOf((await skill.evaluate!(ctx)).breaches[0]).supporting.map((f: any) => f.label.en)).toContain("Suggested reply")
  })
})

describe("support.unresolved_ageing", () => {
  it("flags a silent customer (check-in and resolve) and a long-open conversation (take and task), skips waiting and escalated ones", async () => {
    const rows = [
      conv("cnv_silent", { age: 400, wait: 300, over: { last_customer_message_at: hoursAgo(300), last_business_reply_at: hoursAgo(200), status: "pending" } }),
      conv("cnv_long", { age: 200, wait: 100, over: { last_customer_message_at: hoursAgo(100), last_business_reply_at: hoursAgo(90) } }),
      conv("cnv_waiting", { age: 300, wait: 100 }),
      conv("cnv_esc", { age: 300, over: { escalated: true, last_business_reply_at: hoursAgo(1) } }),
      conv("cnv_young", { age: 20, over: { last_business_reply_at: hoursAgo(1), last_customer_message_at: hoursAgo(2) } }),
    ]
    const { ctx, skill } = fake("support.unresolved_ageing", { caps: { "support.conversations.list": list(rows) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key).sort()).toEqual(["support.unresolved:cnv_long", "support.unresolved:cnv_silent"])
    const silent = ev.breaches.find((b: any) => b.subject_key.endsWith("silent"))!
    expect(capsOf(silent)).toEqual(["support.messages.send", "support.conversations.update"])
    expect(adviceOf(silent).prepared[1].input).toMatchObject({ status: "resolved" })
    expect(editableOf("support.conversations.update", adviceOf(silent).prepared[1].input).map((e: any) => e.field)).toEqual(["reason"])
    const long = ev.breaches.find((b: any) => b.subject_key.endsWith("long"))!
    expect(capsOf(long)).toEqual(["support.conversations.update", "memory.assignments.save"])
    expect(long.severity).toBe("warning")
  })
  it("is silent without the helpdesk", async () => {
    const { ctx, skill } = fake("support.unresolved_ageing")
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("support.repeat_contact", () => {
  const recent = (id: string, o: any = {}) => conv(id, { age: 100, wait: 90, ...o, over: { last_business_reply_at: hoursAgo(80), ...(o.over ?? {}) } })
  it("flags a customer and an order with repeated contact, with counts and ids only", async () => {
    const rows = [recent("c1", { customer: "cus_9", order: "ord_1" }), recent("c2", { customer: "cus_9", order: "ord_1" }), recent("c3", { customer: "cus_9" }), recent("c4", { customer: "cus_2" })]
    const { ctx, skill } = fake("support.repeat_contact", { caps: { "support.conversations.list": list(rows), "orders.get": order() } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key).sort()).toEqual(["support.repeat_contact:customer:cus_9", "support.repeat_contact:order:ord_1"])
    const cu = ev.breaches.find((b: any) => b.subject_key.includes("customer"))!
    expect(adviceOf(cu).target).toEqual({ screen: "customers.detail", id: "cus_9" })
    expect(capsOf(cu)[0]).toBe("memory.assignments.save")
    expect(JSON.stringify(ev.breaches)).not.toMatch(/SECRET|Private Name/)
  })
  it("says nothing below the thresholds and ignores conversations older than the window", async () => {
    const rows = [recent("c1", { customer: "cus_9" }), recent("c2", { customer: "cus_9" }), conv("old", { customer: "cus_9", age: 24 * 60 })]
    const { ctx, skill } = fake("support.repeat_contact", { caps: { "support.conversations.list": list(rows) } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("support.complaint_patterns", () => {
  it("flags a repeated complaint tag and a product behind several complaints", async () => {
    const rows = ["a", "b", "c"].map((x, i) => conv(`c_${x}`, { age: 48, order: `ord_${i}`, tags: ["damaged_item"] }))
    const { ctx, skill } = fake("support.complaint_patterns", { caps: { "support.conversations.list": list(rows), "orders.get": (i: any) => order({ id: i.id, items_detail: [{ title: "Oud Oil" }, { title: `Other ${i.id}` }] }) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key).sort()).toEqual(["support.pattern:product:oud-oil", "support.pattern:tag:damaged_item"])
    expect(adviceOf(ev.breaches.find((b: any) => b.subject_key.includes("product"))!).what.en).toMatch(/Oud Oil/)
  })
  it("is silent for fewer cases or without the helpdesk", async () => {
    const rows = [conv("c_a", { tags: ["damaged_item"] }), conv("c_b", { tags: ["positive_feedback"] })]
    expect((await fake("support.complaint_patterns", { caps: { "support.conversations.list": list(rows) } }).skill.evaluate!(fake("support.complaint_patterns", { caps: { "support.conversations.list": list(rows) } }).ctx)).breaches).toEqual([])
    const f = fake("support.complaint_patterns")
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
  })
})

describe("support.escalation_candidates", () => {
  it("needs two signals, prepares the reply first and an editable escalation reason the manager runs", async () => {
    const rows = [
      conv("cnv_hot", { wait: 40, tags: ["complaint"], over: { priority: "high" } }),
      conv("cnv_one", { wait: 3, tags: ["complaint"] }),
      conv("cnv_done", { wait: 40, tags: ["complaint"], over: { escalated: true, priority: "urgent" } }),
    ]
    const { ctx, skill, calls } = fake("support.escalation_candidates", { caps: { "support.conversations.list": list(rows) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key)).toEqual(["support.escalation_candidate:cnv_hot"])
    expect(ev.breaches[0].severity).toBe("critical")
    expect(capsOf(ev.breaches[0])).toEqual(["support.messages.send", "support.conversations.escalate"])
    const esc = adviceOf(ev.breaches[0]).prepared[1]
    expect(esc.input.reason).toMatch(/high priority/)
    expect(editableOf(esc.capability, esc.input).map((e: any) => e.field)).toEqual(["reason"])
    expect(calls.some((c) => c.cap === "support.conversations.escalate")).toBe(false)
  })
  it("counts a Maryam handoff and a very long thread as signals", async () => {
    const rows = [conv("cnv_h", { wait: 1, age: 100, over: { ai_state: "handoff_requested", ai_reason: "refund_or_money", message_count: 20 } })]
    const { ctx, skill } = fake("support.escalation_candidates", { caps: { "support.conversations.list": list(rows) } })
    expect((await skill.evaluate!(ctx)).breaches[0].data.signals).toEqual(["handoff", "long_thread"])
  })
})

describe("support.escalation_followup", () => {
  const esc = (id: string, hours: number, o: any = {}) => conv(id, { over: { escalated: true, escalation: { at: hoursAgo(hours), by: "business", reason: "internal reason", deescalated_at: null }, ...o } })
  it("flags an escalation with no update (reply and take) and an old open one (task), skips fresh and de-escalated ones", async () => {
    const rows = [esc("e_noupdate", 30), esc("e_old", 60, { last_business_reply_at: hoursAgo(10) }), esc("e_fresh", 2), esc("e_back", 100, { escalation: { at: hoursAgo(100), deescalated_at: hoursAgo(5) } })]
    const { ctx, skill } = fake("support.escalation_followup", { caps: { "support.conversations.list": list(rows) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key)).toEqual(["support.escalation_overdue:e_noupdate", "support.escalation_overdue:e_old"])
    expect(ev.breaches[0].severity).toBe("critical")
    expect(capsOf(ev.breaches[0])).toEqual(["support.messages.send", "support.conversations.update"])
    expect(capsOf(ev.breaches[1])).toEqual(["memory.assignments.save", "support.conversations.update"])
    expect(JSON.stringify(ev.breaches)).not.toMatch(/internal reason/)
    const n: any = skill.notice!(ctx, "escalated", [], 1)
    expect(n.body.ar).toMatch(AR)
  })
})

describe("support.return_refund_backlog", () => {
  const req = (id: string, status: string, days: number) => ({ id, order_id: "ord_1", order_display_id: 1001, kind: "return", status, status_label: { en: status, ar: status }, requested_at: hoursAgo(days * 24), reason: "SECRET REASON" })
  it("prepares accept and decline for an aged request, nothing for a young one, and never runs a decision", async () => {
    const { ctx, skill, calls } = fake("support.return_refund_backlog", { caps: { "orders.customer_requests.list": { requests: [req("rq_old", "requested", 4), req("rq_new", "requested", 1)], count: 2 }, "orders.get": order(), "support.conversations.list": list([]) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key)).toEqual(["support.return_backlog:rq_old"])
    expect(adviceOf(ev.breaches[0]).prepared.map((p: any) => p.input.decision)).toEqual(["accept", "decline"])
    expect(editableOf("orders.customer_requests.decide", adviceOf(ev.breaches[0]).prepared[0].input).map((e: any) => e.field)).toEqual(["reason"])
    expect(JSON.stringify(ev.breaches)).not.toMatch(/SECRET/)
    expect(calls.some((c) => c.cap === "orders.customer_requests.decide")).toBe(false)
  })
  it("for an accepted return prepares the refund approval for what was paid and not yet refunded, plus closing the request", async () => {
    const { ctx, skill } = fake("support.return_refund_backlog", { caps: { "orders.customer_requests.list": { requests: [req("rq_acc", "accepted", 5)], count: 1 }, "orders.get": order({ paid_total: 20, refunded_total: 5.5 }), "support.conversations.list": list([]) } })
    const b = (await skill.evaluate!(ctx)).breaches[0]
    const [refund, close] = adviceOf(b).prepared
    expect(refund).toMatchObject({ capability: "orders.refund", requires_approval: true, input: { order_id: "ord_1", amount: "14.500" } })
    expect(editableOf("orders.refund", refund.input).map((e: any) => e.field)).toEqual(["note"])
    expect(close.input.decision).toBe("resolve")
    expect(b.severity).toBe("warning")
  })
  it("prepares no refund when nothing is left to refund, and uses the currency's decimals", () => {
    expect(refundAction({ id: "o", label: "#1", status: null, fulfillment: null, payment: null, preparation: null, currency: "BHD", paid: 10, refunded: 10, delivered_at: null, items: [] })).toBeNull()
    expect(refundAction({ id: "o", label: "#1", status: null, fulfillment: null, payment: null, preparation: null, currency: "SAR", paid: 10, refunded: 2.5, delivered_at: null, items: [] })!.input.amount).toBe("7.50")
  })
  it("flags a refund conversation with no request on file with a task, and skips orders that have one", async () => {
    const rows = [conv("cnv_r", { age: 40, order: "ord_9", tags: ["refund_request"] }), conv("cnv_s", { age: 40, order: "ord_1", tags: ["refund_request"] })]
    const { ctx, skill } = fake("support.return_refund_backlog", { caps: { "orders.customer_requests.list": { requests: [req("rq_y", "requested", 1)], count: 1 }, "orders.get": order({ id: "ord_9" }), "support.conversations.list": list(rows) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key)).toEqual(["support.refund_conversation:cnv_r"])
    expect(capsOf(ev.breaches[0])).toContain("memory.assignments.save")
  })
  it("is silent when requests cannot be read", async () => {
    const f = fake("support.return_refund_backlog")
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
  })
})

describe("support.resolution_ready", () => {
  it("suggests closing a delivery conversation once the order was delivered, with a confirmation reply and resolving", async () => {
    const rows = [conv("cnv_ok", { order: "ord_1", over: { last_customer_message_at: hoursAgo(80), last_business_reply_at: hoursAgo(70) } }), conv("cnv_wait", { order: "ord_2" })]
    const { ctx, skill } = fake("support.resolution_ready", { caps: { "support.conversations.list": list(rows), "orders.get": order({ fulfillments: [{ delivered_at: hoursAgo(30) }] }) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key)).toEqual(["support.resolution_ready:cnv_ok"])
    expect(capsOf(ev.breaches[0])).toEqual(["support.messages.send", "support.conversations.update"])
    expect(adviceOf(ev.breaches[0]).prepared[0].input.text).toMatch(/#1001/)
    expect(ev.breaches[0].severity).toBe("info")
  })
  it("does not suggest it when the customer wrote after delivery or delivery was too recent", async () => {
    const rows = [conv("cnv_a", { order: "ord_1", over: { last_customer_message_at: hoursAgo(10), last_business_reply_at: hoursAgo(9) } })]
    const { ctx, skill } = fake("support.resolution_ready", { caps: { "support.conversations.list": list(rows), "orders.get": order({ fulfillments: [{ delivered_at: hoursAgo(30) }] }) } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
    const f = fake("support.resolution_ready", { caps: { "support.conversations.list": list([conv("cnv_b", { order: "ord_1", over: { last_customer_message_at: hoursAgo(80), last_business_reply_at: hoursAgo(70) } })]), "orders.get": order({ fulfillments: [{ delivered_at: hoursAgo(2) }] }) } })
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
  })
  it("a resolved return request closes a return conversation", async () => {
    const rows = [conv("cnv_ret", { order: "ord_1", over: { category: { id: "return", label: { en: "Return", ar: "الإرجاع" } }, last_customer_message_at: hoursAgo(80), last_business_reply_at: hoursAgo(70) } })]
    const { ctx, skill } = fake("support.resolution_ready", { caps: { "support.conversations.list": list(rows), "orders.customer_requests.list": (i: any) => (i.status === "resolved" ? { count: 1, requests: [{ order_display_id: 1001 }] } : { count: 0, requests: [] }) } })
    expect((await skill.evaluate!(ctx)).breaches).toHaveLength(1)
  })
})

describe("service quality metrics, support.service_quality and support.weekly_briefing", () => {
  const got = (id: string, createdH: number, firstReplyH: number | null, resolvedH: number | null, reopen = false) => ({
    conversation: { id, created_at: hoursAgo(createdH) },
    history: [...(resolvedH !== null ? [{ type: "status", from: "open", to: "resolved", at: hoursAgo(createdH - resolvedH) }] : []), ...(reopen ? [{ type: "status", from: "resolved", to: "open", at: hoursAgo(1) }] : [])],
    messages: firstReplyH === null ? [] : [{ sender: { party: "business" }, visibility: "public", origin: "human", created_at: hoursAgo(createdH - firstReplyH) }, { sender: { party: "customer" }, visibility: "public", origin: "human", created_at: hoursAgo(createdH) }],
    next_cursor: null,
  })
  it("computes first response, resolution and reopen figures, and never a zero for unknown ones", () => {
    const a = factsOf(got("a", 50, 10, 30))!, b = factsOf(got("b", 40, 20, null, true))!, c = factsOf({ ...got("c", 30, null, null), next_cursor: "more" })!
    expect(a).toMatchObject({ first_response_hours: 10, resolution_hours: 30 })
    expect(b.reopened).toBe(true)
    expect(c.first_response_hours).toBeNull()
    const q = summarize([a, b, c], new Date(now.getTime() - 7 * 864e5), 8)
    expect(q).toMatchObject({ created: 3, responded: 2, median_first_response_hours: 15, within_target_pct: 0, resolved: 1, median_resolution_hours: 30 })
    expect(summarize([], new Date(), 8).median_first_response_hours).toBeNull()
  })
  const week = (n: number, first: number, res: number, reopen = false) => Array.from({ length: n }, (_, i) => got(`c${i}`, 100 + i, first, res, reopen && i < 2))
  const caps = (gs: any[]) => ({ "support.conversations.list": list(gs.map((g) => conv(g.conversation.id))), "support.conversations.get": (i: any) => gs.find((g) => g.conversation.id === i.conversation_id) })
  it("quality: raises one episode per week with the missed measures, silent when on target or with too few conversations", async () => {
    const slow = fake("support.service_quality", { caps: caps(week(6, 12, 100, true)) })
    const ev = await slow.skill.evaluate!(slow.ctx)
    expect(ev.breaches.map((b: any) => b.subject_key)).toEqual(["support.service_quality:2026-W50"])
    expect(ev.decision.misses).toEqual(["first_response", "resolution", "reopen"])
    expect(capsOf(ev.breaches[0])).toEqual(["memory.assignments.save"])
    const good = fake("support.service_quality", { caps: caps(week(6, 2, 10)) })
    expect((await good.skill.evaluate!(good.ctx)).breaches).toEqual([])
    const few = fake("support.service_quality", { caps: caps(week(2, 50, 500)) })
    expect((await few.skill.evaluate!(few.ctx)).breaches).toEqual([])
    const none = fake("support.service_quality")
    expect((await none.skill.evaluate!(none.ctx)).breaches).toEqual([])
  })
  it("briefing: sends only on the chosen weekday, in business time, with counts and times, and is silent without activity", async () => {
    const gs = week(4, 5, 20)
    const base = { ...caps(gs), "orders.customer_requests.list": { requests: [{ requested_at: hoursAgo(72) }], count: 1 } }
    const wrong = fake("support.weekly_briefing", { caps: base, params: { weekday: "mon" } })
    expect(await wrong.skill.run!(wrong.ctx)).toEqual({ decision: { skipped: "not_the_day" } })
    expect(localWeekday(now, "Asia/Bahrain")).toBe("thu")
    const ok = fake("support.weekly_briefing", { caps: base, params: { weekday: "thu" } })
    const out: any = await ok.skill.run!(ok.ctx)
    expect(out.decision.delivered).toBe(true)
    const n = ok.notified[0].n
    expect(ok.notified[0].to).toBe("managers_and_owners")
    expect(n.body.en).toMatch(/4 new conversations/)
    expect(n.body.ar).toMatch(AR)
    expect(isKnownTarget(n.data.target.screen)).toBe(true)
    const quiet = fake("support.weekly_briefing", { caps: { "support.conversations.list": list([]), "orders.customer_requests.list": { requests: [], count: 0 } }, params: { weekday: "thu" } })
    expect(await quiet.skill.run!(quiet.ctx)).toEqual({ decision: { skipped: "no_activity" } })
    expect(quiet.notified).toEqual([])
    const down = fake("support.weekly_briefing", { params: { weekday: "thu" } })
    expect(await down.skill.run!(down.ctx)).toEqual({ decision: { skipped: "helpdesk_unavailable" } })
  })
})

describe("prepared action edits", () => {
  it("only the words can be edited; ids, statuses, decisions and amounts cannot", () => {
    expect(applyEdits("support.messages.send", { conversation_id: "c", text: "a", visibility: "public" }, { text: "  Hello  " })).toEqual({ conversation_id: "c", text: "Hello", visibility: "public" })
    const bad = (cap: string, input: any, e: any) => { try { applyEdits(cap, input, e); return null } catch (x: any) { return x.details?.reason } }
    expect(bad("support.messages.send", { conversation_id: "c", text: "a" }, { conversation_id: "d" })).toBe("edit_not_allowed")
    expect(bad("support.messages.send", { conversation_id: "c", text: "a" }, { visibility: "internal" })).toBe("edit_not_allowed")
    expect(bad("support.messages.send", { conversation_id: "c", text: "a" }, { text: "x".repeat(4001) })).toBe("edit_too_long")
    expect(bad("orders.refund", { order_id: "o", amount: "5.000", note: "n" }, { amount: "500" })).toBe("edit_not_allowed")
    expect(bad("orders.customer_requests.decide", { order_id: "o", request_id: "r", decision: "accept", reason: "ok ok" }, { decision: "decline" })).toBe("edit_not_allowed")
    expect(bad("support.conversations.escalate", { conversation_id: "c", reason: "long wait" }, { reason: "no" })).toBe("edit_too_short")
    expect(bad("support.conversations.update", { conversation_id: "c", status: "resolved", reason: "done" }, { status: "closed" })).toBe("edit_not_allowed")
  })
})

describe("Maryam review follow-ups", () => {
  const req = (id: string, status: string, days: number) => ({ id, order_id: "ord_1", order_display_id: 1001, kind: "return", status, status_label: { en: status, ar: status }, requested_at: hoursAgo(days * 24), reason: "x" })
  it("the refund preview lists the order's line items with their values and keeps the amount non-editable", async () => {
    const items = [{ title: "Oud Oil", quantity: 2, total: 12 }, { title: "Rose Water", quantity: 1, unit_price: 8 }]
    const { ctx, skill } = fake("support.return_refund_backlog", { caps: { "orders.customer_requests.list": { requests: [req("rq_acc", "accepted", 5)], count: 1 }, "orders.get": order({ paid_total: 20, items_detail: items }), "support.conversations.list": list([]) } })
    const [refund] = adviceOf((await skill.evaluate!(ctx)).breaches[0]).prepared
    expect(refund.preview.en).toContain("Oud Oil x2 (12.000 BHD)")
    expect(refund.preview.en).toContain("Rose Water x1 (8.000 BHD)")
    expect(refund.preview.ar).toContain("Oud Oil x2")
    expect(refund.preview.ar).toMatch(AR)
    expect(refund.input.amount).toBe("20.000")
    expect(editableOf("orders.refund", refund.input).map((e: any) => e.field)).toEqual(["note"])
  })
  it("no skill or the engine ever executes a prepared reply or action: replies are only prepared", async () => {
    const fs = await import("fs"), path = await import("path")
    const dir = path.join(__dirname, "../workforce")
    const files = [...fs.readdirSync(path.join(dir, "skills")).filter((f: string) => f.startsWith("support-")).map((f: string) => path.join(dir, "skills", f)), path.join(dir, "support-kit.ts"), path.join(dir, "engine.ts")]
    for (const f of files) expect(fs.readFileSync(f, "utf8")).not.toMatch(/executeAction|workforce\.actions\.run/)
    const rows = [conv("cnv_a", { wait: 30, order: "ord_1", tags: ["complaint"], over: { priority: "urgent" } })]
    let prepared = 0
    for (const k of MARYAM) {
      const { ctx, skill, calls } = fake(k, { caps: { "support.conversations.list": list(rows), "orders.get": order(), "orders.customer_requests.list": { requests: [req("rq_a", "accepted", 5)], count: 1 } } })
      if (!skill.evaluate) continue
      const ev = await skill.evaluate(ctx)
      for (const c of calls) expect(NEVER_DECLARED).not.toContain(c.cap)
      for (const b of ev.breaches) for (const p of adviceOf(b).prepared ?? []) { prepared++; if (p.capability === "support.messages.send") expect(p.requires_approval).toBe(false) }
    }
    expect(prepared).toBeGreaterThan(0)
  })
  it("memory.assignments.save is only reached through the shared taskAction helper", async () => {
    const fs = await import("fs"), path = await import("path")
    const dir = path.join(__dirname, "../workforce")
    const files = [...fs.readdirSync(path.join(dir, "skills")).filter((f: string) => f.startsWith("support-")).map((f: string) => path.join(dir, "skills", f)), path.join(dir, "support-kit.ts")]
    for (const f of files) expect(fs.readFileSync(f, "utf8")).not.toMatch(/capability:\s*["']memory\.assignments\.save["']/)
    expect(fs.readFileSync(path.join(dir, "support-kit.ts"), "utf8")).toMatch(/taskAction\(\{/)
    expect(fs.readFileSync(path.join(dir, "advice.ts"), "utf8")).toMatch(/capability: "memory\.assignments\.save"/)
    for (const f of files.filter((x: string) => !x.endsWith("support-kit.ts"))) expect(fs.readFileSync(f, "utf8")).not.toMatch(/\btaskAction\b/)
  })
})
