jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import * as fs from "fs"
import * as path from "path"
import "../capabilities"
import { getSkill } from "../workforce"
import { resolveParams } from "../workforce/params"
import { rebuildPrepared } from "../workforce/actions"
import { isKnownTarget } from "../workforce/targets"

/**
 * Published examples of Maryam's (support) notifications for the Apple integration: the real output of each skill's evaluate and
 * run on synthetic data, with placeholder action ids (wfact_example_N). Regenerate with WRITE_FIXTURES=1.
 */
const FIXTURE = path.resolve(__dirname, "../../../../../../docs/contracts/maryam-notification-examples.json")
const now = new Date("2026-12-10T10:00:00Z")
const tenant = { id: "ten_example", name: "Example Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }
const AR = /[؀-ۿ]/
const hoursAgo = (h: number) => new Date(now.getTime() - h * 36e5).toISOString()

function ctxFor(key: string, answers: Record<string, any>, params: Record<string, any> = {}) {
  const skill = getSkill(key)!
  const sent: any[] = []
  const ans = (cap: string, i: any) => (typeof answers[cap] === "function" ? answers[cap](i) : answers[cap])
  const ctx: any = {
    now, tenant, tenantId: "ten_example", params: resolveParams(skill, params), run: { id: "run_example", dry_run: false }, openedAt: async () => new Map(),
    call: async (cap: string, i: any) => ans(cap, i),
    tryCall: async (cap: string, i: any) => { const d = ans(cap, i); return d === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: d } },
    notify: async (n: any) => { sent.push(n); return 1 },
  }
  return { skill, ctx, sent }
}
const bind = async (n: any) => { let seq = 0; return rebuildPrepared(n.data ?? {}, (_i: number, p: any) => ({ id: `wfact_example_${++seq}`, kind: String(p.id), status: "prepared", expires_at: new Date(now.getTime() + 7 * 864e5) })) }

function conv(id: string, o: any = {}) {
  return {
    id, kind: "customer_business", status: "open", category: { id: o.category ?? "delivery", label: { en: "Delivery", ar: "التوصيل" } }, priority: "normal", escalated: false,
    parties: [{ type: "customer", id: o.customer ?? "cus_example_1" }], assignee: null, tags: (o.tags ?? []).map((t: string) => ({ id: t })), ai_state: null, ai_reason: null, escalation: null, suggestion: null,
    links: { order_id: o.order ?? null, customer_request_id: null }, created_at: hoursAgo(o.age ?? 30), updated_at: hoursAgo(1), last_message_at: hoursAgo(o.wait ?? 10), message_count: 3,
    last_customer_message_at: hoursAgo(o.wait ?? 10), last_business_reply_at: null, status_changed_at: hoursAgo(o.age ?? 30), ...o.over,
  }
}
const list = (rows: any[]) => ({ conversations: rows, next_cursor: null })
const order = (o: any = {}) => ({ id: "ord_example_1", display_id: 1042, status: "pending", fulfillment_status: "shipped", payment_status: "captured", currency_code: "bhd", paid_total: 24.5, refunded_total: 0, fulfillments: [], items_detail: [{ title: "Oud Oil 50ml" }], ...o })

async function example(key: string, answers: Record<string, any>, pick: string, params: Record<string, any> = {}) {
  const { skill, ctx } = ctxFor(key, answers, params)
  const ev = await skill.evaluate!(ctx)
  const b = ev.breaches.find((x: any) => x.subject_key === pick)
  if (!b) throw new Error(`no breach ${pick} for ${key}: ${ev.breaches.map((x: any) => x.subject_key)}`)
  const n = skill.notice!(ctx, "opened", [{ data: b.data, subject_key: b.subject_key, severity: b.severity }])!
  return { skill_key: key, subject: pick, severity: n.severity, title: n.title, body: n.body, data: { type: "workforce", specialist: skill.specialist, skill_key: key, route: "business.workforce.specialist", ...(await bind(n)) } }
}

const doneRep = { last_customer_message_at: hoursAgo(80), last_business_reply_at: hoursAgo(70) }
const got = (id: string, createdH: number, firstH: number, resolvedH: number) => ({
  conversation: { id, created_at: hoursAgo(createdH) }, history: [{ type: "status", from: "open", to: "resolved", at: hoursAgo(createdH - resolvedH) }],
  messages: [{ sender: { party: "business" }, visibility: "public", origin: "human", created_at: hoursAgo(createdH - firstH) }], next_cursor: null,
})

async function briefing() {
  const gs = [0, 1, 2, 3, 4].map((i) => got(`c${i}`, 100 + i, 5 + i, 20 + i))
  const { skill, ctx, sent } = ctxFor("support.weekly_briefing", { "support.conversations.list": list(gs.map((g) => conv(g.conversation.id))), "support.conversations.get": (i: any) => gs.find((g) => g.conversation.id === i.conversation_id), "orders.customer_requests.list": { requests: [{ requested_at: hoursAgo(96) }], count: 1 } }, { weekday: "thu" })
  await skill.run!(ctx)
  const n = sent[0]
  return { skill_key: "support.weekly_briefing", subject: "scheduled", severity: n.severity, title: n.title, body: n.body, data: { type: "workforce", specialist: "support", skill_key: "support.weekly_briefing", route: "business.workforce.specialist", ...(await bind(n)) } }
}

async function build() {
  const req = (id: string, status: string, days: number) => ({ id, order_id: "ord_example_1", order_display_id: 1042, kind: "return", status, status_label: { en: status === "accepted" ? "Accepted" : "Requested", ar: status === "accepted" ? "مقبول" : "مطلوب" }, requested_at: hoursAgo(days * 24) })
  const esc = (id: string, h: number) => conv(id, { over: { escalated: true, escalation: { at: hoursAgo(h), by: "business", reason: "internal", deescalated_at: null } } })
  const gs = [0, 1, 2, 3, 4, 5].map((i) => got(`c${i}`, 100 + i, 12 + i, 100 + i))
  const patt = ["a", "b", "c"].map((x, i) => conv(`cnv_example_${x}`, { age: 48, order: `ord_example_${i}`, tags: ["damaged_item"] }))
  return [
    await example("support.unanswered_conversations", { "support.conversations.list": list([conv("cnv_example_1", { wait: 6, order: "ord_example_1" })]), "orders.get": order() }, "support.unanswered:cnv_example_1"),
    await example("support.unresolved_ageing", { "support.conversations.list": list([conv("cnv_example_2", { age: 400, wait: 300, over: { last_customer_message_at: hoursAgo(300), last_business_reply_at: hoursAgo(200), status: "pending" } })]) }, "support.unresolved:cnv_example_2"),
    await example("support.repeat_contact", { "support.conversations.list": list(["a", "b", "c"].map((x) => conv(`cnv_example_${x}`, { age: 100, wait: 90, over: { last_business_reply_at: hoursAgo(80) } }))) }, "support.repeat_contact:customer:cus_example_1"),
    await example("support.complaint_patterns", { "support.conversations.list": list(patt), "orders.get": order() }, "support.pattern:tag:damaged_item"),
    await example("support.escalation_candidates", { "support.conversations.list": list([conv("cnv_example_3", { wait: 40, tags: ["complaint"], over: { priority: "high" } })]) }, "support.escalation_candidate:cnv_example_3"),
    await example("support.escalation_followup", { "support.conversations.list": list([esc("cnv_example_4", 30)]) }, "support.escalation_overdue:cnv_example_4"),
    await example("support.return_refund_backlog", { "orders.customer_requests.list": { requests: [req("rq_example_1", "accepted", 5)], count: 1 }, "orders.get": order(), "support.conversations.list": list([]) }, "support.return_backlog:rq_example_1"),
    await example("support.resolution_ready", { "support.conversations.list": list([conv("cnv_example_5", { order: "ord_example_1", over: doneRep })]), "orders.get": order({ fulfillments: [{ delivered_at: hoursAgo(30) }] }) }, "support.resolution_ready:cnv_example_5"),
    await example("support.service_quality", { "support.conversations.list": list(gs.map((g) => conv(g.conversation.id))), "support.conversations.get": (i: any) => gs.find((g) => g.conversation.id === i.conversation_id) }, "support.service_quality:2026-W50"),
    await briefing(),
  ]
}

describe("Maryam notification examples", () => {
  it("every example is bilingual, links only known screens, prepares replies and decisions only as actions a person runs, and carries no customer data", async () => {
    const allowed = ["support.messages.send", "support.conversations.update", "support.conversations.escalate", "orders.customer_requests.decide", "orders.refund", "memory.assignments.save"]
    for (const x of await build()) {
      expect(x.title.ar).toMatch(AR)
      expect(x.body.ar).toMatch(AR)
      const d: any = x.data
      const screens = new Set<string>()
      if (d.target) screens.add(d.target.screen)
      for (const a of d.advice ?? []) { if (a.target) screens.add(a.target.screen); for (const p of a.prepared ?? []) { if (p.target) screens.add(p.target.screen); expect(p.id).toMatch(/^wfact_example_/); expect(allowed).toContain(p.capability); expect(p.label.ar).toMatch(AR); if (p.capability === "orders.refund") expect(p.requires_approval).toBe(true) } }
      for (const s of screens) expect(isKnownTarget(s)).toBe(true)
      expect(JSON.stringify(x)).not.toMatch(/@|"email"|"phone"|"display_name"|SECRET/)
    }
  })
  it("matches the published examples file (regenerate with WRITE_FIXTURES=1)", async () => {
    const doc = { note: "Real output of Maryam's skills with synthetic conversations and placeholder action ids (wfact_example_N). Notices carry counts, ages, categories, order numbers and ids, never a customer name, contact detail, subject or message text. Production ids are wfact_<ulid>.", generated_for: "Apple integration of Maryam (Customer Support Intelligence)", examples: await build() }
    const text = JSON.stringify(doc, null, 2) + "\n"
    if (process.env.WRITE_FIXTURES === "1") { fs.mkdirSync(path.dirname(FIXTURE), { recursive: true }); fs.writeFileSync(FIXTURE, text) }
    expect(fs.readFileSync(FIXTURE, "utf8")).toBe(text)
  })
})
