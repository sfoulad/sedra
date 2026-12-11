import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { asValue } from "@medusajs/framework/awilix"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { mintCustomerToken } from "../../src/lib/foulad/customer-auth"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { triageIdle } from "../../src/lib/foulad/helpdesk-triage"
import { FakeProvider } from "../../src/lib/foulad/native-ai/providers/fake"
import { MemoryLedgerStore } from "../../src/lib/foulad/native-ai/ledger"
import { LEDGER_KEY, PROVIDER_KEY } from "../../src/lib/foulad/native-ai/run-assignment"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(300 * 1000)

/**
 * Helpdesk H2 (docs/contracts/helpdesk.md): customer <-> business conversations, privacy between the three parties,
 * escalation to Sedra support and back, Maryam's classification, drafts and owner-authorized automatic answers (fake
 * AI provider only, never the Claude API), handoff to a person, credits exhausted, AI assistants limited to reading
 * and drafts, tenant isolation and idempotency.
 */
const SHA = "abc2a2b"
const ACTIVE = { deployed_sha: SHA, core_checks: { passed_at: "2026-12-01T08:00:00Z" }, apple_confirmed_at: "2026-12-01T08:30:00Z", apple_build: "50", owner_approved_by: "user_owner", owner_approved_at: "2026-12-01T09:00:00Z" }
const GATE = { sha: SHA, passed: true, checked_at: "2026-12-01T08:00:00Z" }

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Helpdesk H2", () => {
      const ctx: Record<string, any> = {}
      let n = 0
      let saved: Record<string, string | undefined> = {}
      const H = (token: string, extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${token}`, "idempotency-key": `k2-${++n}`, ...extra }, validateStatus: () => true })
      const C = (extra: Record<string, string> = {}) => H(ctx.cust, { "x-publishable-api-key": ctx.pk, ...extra })
      const user = async (email: string, first_name?: string) => {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email, first_name }] } as any })
        return result[0].id as string
      }
      // The scripted model: what Maryam "answers" for each conversation subject.
      let script: (task: any) => any = () => ({})
      const assistant = () => ({ type: "api_client" as const, id: "apic_it_hd2", scopes: "*" as const, platformAdmin: false, memberships: { [ctx.biz.id]: "manager" as const } })
      const mcp = (capability: string, input: any) => invoke(getContainer(), assistant(), { capability, tenant: ctx.biz.id, input, idempotency_key: `it-hd2-mcp-${++n}-${Date.now()}` }, { channel: "mcp" }) as Promise<any>

      beforeAll(() => {
        saved = { a: process.env.SEDRA_NATIVE_AI, b: process.env.FOULAD_BUILD_SHA }
        process.env.SEDRA_NATIVE_AI = "enabled"
        process.env.FOULAD_BUILD_SHA = SHA
      })
      afterAll(() => {
        if (saved.a === undefined) delete process.env.SEDRA_NATIVE_AI; else process.env.SEDRA_NATIVE_AI = saved.a
        if (saved.b === undefined) delete process.env.FOULAD_BUILD_SHA; else process.env.FOULAD_BUILD_SHA = saved.b
      })

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const t = await provisionTenant(c, { handle: "hd2-shop", name: "HD2 Shop" })
        ctx.biz = t.tenant
        ctx.pk = t.publishable_key
        ctx.other = (await provisionTenant(c, { handle: "hd2-other", name: "HD2 Other" })).tenant
        ctx.ownerId = await user("hd2-owner@sedra.test", "Khalid")
        ctx.mgrId = await user("hd2-mgr@sedra.test", "Mona")
        ctx.opId = await user("hd2-op@sedra.test", "Omar")
        ctx.otherOwnerId = await user("hd2-other@sedra.test", "Other")
        ctx.adminId = await user("hd2-admin@sedra.test", "Admin")
        await tenants.createTenantMembers([
          { tenant_id: ctx.biz.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" },
          { tenant_id: ctx.biz.id, actor_type: "user", actor_id: ctx.mgrId, role: "manager" },
          { tenant_id: ctx.biz.id, actor_type: "user", actor_id: ctx.opId, role: "operator" },
          { tenant_id: ctx.other.id, actor_type: "user", actor_id: ctx.otherOwnerId, role: "owner" },
        ])
        await tenants.createPlatformAdmins({ user_id: ctx.adminId })
        ctx.owner = (await issueSession(c, ctx.ownerId, "email")).access_token
        ctx.mgr = (await issueSession(c, ctx.mgrId, "email")).access_token
        ctx.op = (await issueSession(c, ctx.opId, "email")).access_token
        ctx.otherOwner = (await issueSession(c, ctx.otherOwnerId, "email")).access_token
        ctx.admin = (await issueSession(c, ctx.adminId, "email")).access_token

        const email = "hd2-shopper@example.com"
        const [cu] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email, first_name: "Layla", has_account: true }])
        ctx.customerId = cu.id
        const ai = await c.resolve(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "sedra_email", entity_id: email, user_metadata: { email, email_verified: true } }], app_metadata: { customer_id: cu.id } } as any)
        ctx.cust = mintCustomerToken(c, cu.id, (ai as any).id, "sedra_email").token
        const [o] = await c.resolve(Modules.ORDER).createOrders([{ email, currency_code: "bhd", customer_id: cu.id, sales_channel_id: (t as any).sales_channel_id, region_id: (t as any).region_id, status: "pending", items: [{ title: "Lamp", quantity: 1, unit_price: 5 }] }] as any)
        ctx.orderId = o.id

        // Native AI for this business only, through the fake provider and an in-memory ledger.
        ctx.ledger = new MemoryLedgerStore({ enabled: true, allowed_tenants: [ctx.biz.id], office_activations: { [ctx.biz.id]: ACTIVE }, office_build_gate: GATE, period_credit_usd_e4: 1_000_000 } as any)
        ctx.provider = new FakeProvider((task: any) => script(task))
        c.register(PROVIDER_KEY, asValue(ctx.provider))
        c.register(LEDGER_KEY, asValue(ctx.ledger))
      })

      const biz = () => `/sedra/app/businesses/${ctx.biz.id}/helpdesk`
      const cust = "/sedra/customer/helpdesk"
      const subjectOf = (task: any) => JSON.parse(task.messages[0].text).conversation.subject as string

      it("customer <-> business: privacy, Maryam's draft, escalation to Sedra and back, AI assistants draft only", async () => {
        script = () => ({ structured: { category: "delivery", priority: "high", tags: ["where_is_my_order", "late_delivery"], intent: "where_is_my_order", sensitive: false, needs_person: false, confidence: 0.9, reply: "Your lamp leaves today.", reply_language: "en", resolvable: true } })

        // AI is off until the business owner opts in (owner decision 2026-12-08): rules classify, no credits are spent.
        const initial = await api.get(`${biz()}/settings`, H(ctx.owner))
        expect(initial.data).toMatchObject({ ai: "off", auto_resolve_categories: [] })
        const offConv = await api.post(`${cust}/conversations`, { subject: "Opt-in check", category: "order", text: "Where is my parcel?" }, C())
        expect(offConv.status).toBe(200)
        await triageIdle()
        const offGot = await api.get(`${biz()}/conversations/${offConv.data.conversation.id}`, H(ctx.op))
        expect(offGot.data.conversation).toMatchObject({ ai_state: null })
        expect(offGot.data.conversation.triage).toMatchObject({ source: "rules" })
        expect(offGot.data.conversation.suggestion ?? null).toBeNull()
        // A manager cannot opt in; the owner can.
        const noOptIn = await api.post(`${biz()}/settings`, { ai: "draft" }, H(ctx.mgr))
        expect(noOptIn.status).toBe(403)
        expect(noOptIn.data.error.details.reason).toBe("owner_required")
        expect((await api.post(`${biz()}/settings`, { ai: "draft" }, H(ctx.owner))).status).toBe(200)

        // The customer writes about their order; the business, not Sedra, receives it.
        const created = await api.post(`${cust}/conversations`, { subject: "Where is my lamp", category: "order", text: "It has been a week.", order_id: ctx.orderId }, C())
        expect(created.status).toBe(200)
        const conv = created.data.conversation
        expect(conv).toMatchObject({ kind: "customer_business", status: "open", escalated: false, business: { id: ctx.biz.id, display_name: "HD2 Shop" }, links: { order_id: ctx.orderId } })
        expect(conv).not.toHaveProperty("triage")
        expect(conv).not.toHaveProperty("tags")
        expect(conv.allowed_actions).toEqual(["reply"])
        await triageIdle()

        // Maryam classified it (AI, credits from the fake provider), raised the priority, tagged it and drafted a reply.
        const got = await api.get(`${biz()}/conversations/${conv.id}`, H(ctx.op))
        expect(got.status).toBe(200)
        expect(got.data.conversation.triage).toMatchObject({ ai_unavailable: null })
        expect(got.data.conversation).toMatchObject({ category: { id: "delivery" }, priority: "high", ai_state: "active", triage: { source: "ai", category: "delivery" } })
        expect(got.data.conversation.tags.map((t: any) => t.id)).toEqual(expect.arrayContaining(["where_is_my_order", "late_delivery"]))
        const draftId = got.data.conversation.suggestion.draft_message_id
        expect(got.data.messages.find((m: any) => m.id === draftId)).toMatchObject({ visibility: "draft", text: "Your lamp leaves today.", sender: { ai: true, specialist: "support" } })
        expect(ctx.provider.calls).toHaveLength(1)
        // Personal data is masked before it reaches the model.
        expect(JSON.stringify(ctx.provider.calls[0].messages)).not.toContain("hd2-shopper@example.com")
        const access: any = getContainer().resolve(APP_ACCESS_MODULE)
        expect((await access.listAppNotifications({ user_id: ctx.ownerId, type: "conversation" }, { take: 20 })).map((n: any) => n.data?.conversation_id)).toContain(conv.id)

        // Sedra administration has no access before escalation.
        expect((await api.get(`/sedra/app/admin/helpdesk/conversations/${conv.id}`, H(ctx.admin))).status).toBe(404)
        // Another business never sees it.
        expect((await api.get(`/sedra/app/businesses/${ctx.other.id}/helpdesk/conversations/${conv.id}`, H(ctx.otherOwner))).status).toBe(404)

        // An AI assistant reads and drafts; it never sends, changes or escalates.
        const read = await mcp("support.conversations.get", { conversation_id: conv.id })
        expect(read).toMatchObject({ ok: true, meta: { untrusted_content: true } })
        expect(read.data.conversation.allowed_actions).toEqual(["draft"])
        const drafted = await mcp("support.messages.send", { conversation_id: conv.id, text: "Assistant suggestion" })
        expect(drafted.error ?? null).toBeNull()
        expect(drafted.data.message).toMatchObject({ visibility: "draft", text: "Assistant suggestion" })
        for (const [cap, input] of [["support.conversations.update", { conversation_id: conv.id, status: "closed" }], ["support.conversations.escalate", { conversation_id: conv.id, reason: "Please help" }], ["support.drafts.send", { message_id: draftId }]] as const) {
          const r = await mcp(cap, input)
          expect(r.ok).toBe(false)
          expect(r.error.code).toBe("forbidden")
        }

        // A business note stays internal; the person sends Maryam's draft with an edit; the assistant's draft is discarded.
        expect((await api.post(`${biz()}/conversations/${conv.id}/messages`, { text: "Courier called", visibility: "internal" }, H(ctx.op))).status).toBe(200)
        const sent = await api.post(`${biz()}/drafts/${draftId}/send`, { text: "Your lamp leaves today, Layla." }, H(ctx.op))
        expect(sent.status).toBe(200)
        expect((await api.post(`${biz()}/drafts/${drafted.data.message.id}/discard`, {}, H(ctx.op))).status).toBe(200)

        // The customer sees only public messages, from the business (not staff names), and never drafts or notes.
        const mine = await api.get(`${cust}/conversations/${conv.id}`, C())
        expect(mine.status).toBe(200)
        expect(mine.data.messages.map((m: any) => m.text)).toEqual(["Your lamp leaves today, Layla.", "It has been a week."])
        expect(mine.data.messages[0].sender).toMatchObject({ party: "business", display_name: "HD2 Shop", id: ctx.biz.id })
        expect(JSON.stringify(mine.data)).not.toMatch(/Courier called|Assistant suggestion|Omar|triage|draft_message_id/)
        // History: status changes only, by the business as a whole (no staff, no Maryam's triage, no drafts).
        expect(mine.data.history).toEqual([{ type: "status", at: expect.any(String), from: null, to: "open", actor: { type: "customer", id: ctx.customerId, display_name: "Layla" } }])
        expect((await api.get(`${cust}/conversations`, C())).data.conversations[0]).toMatchObject({ id: conv.id, unread: 1 })
        expect((await api.post(`${cust}/conversations/${conv.id}/read`, {}, C())).status).toBe(200)

        // The customer cannot escalate before 48 hours without a reply; an operator cannot escalate (support.manage).
        const early = await api.post(`${cust}/conversations/${conv.id}/escalate`, { reason: "No answer" }, C())
        expect(early.status).toBe(409)
        expect(early.data.error.details.reason).toBe("escalation_too_early")
        expect((await api.post(`${biz()}/conversations/${conv.id}/escalate`, { reason: "Courier dispute" }, H(ctx.op))).status).toBe(403)

        // A manager escalates: Sedra support joins and sees the case; the customer sees it joined.
        const esc = await api.post(`${biz()}/conversations/${conv.id}/escalate`, { reason: "Courier dispute" }, H(ctx.mgr))
        expect(esc.status).toBe(200)
        expect(esc.data.conversation).toMatchObject({ escalated: true, escalation: { by: "business", reason: "Courier dispute" } })
        const admin = await api.get(`/sedra/app/admin/helpdesk/conversations/${conv.id}`, H(ctx.admin))
        expect(admin.status).toBe(200)
        // Sedra sees the public conversation only: business notes and drafts stay the business's.
        expect(admin.data.messages.map((m: any) => m.text)).toEqual(expect.arrayContaining(["It has been a week.", "Your lamp leaves today, Layla."]))
        expect(admin.data.messages.map((m: any) => m.text)).not.toEqual(expect.arrayContaining(["Courier called"]))
        expect(admin.data.messages.map((m: any) => m.text)).not.toContain("Assistant suggestion")
        expect(admin.data.conversation.allowed_actions).toContain("deescalate")
        const custEsc = await api.get(`${cust}/conversations/${conv.id}`, C())
        expect(custEsc.data.conversation).toMatchObject({ escalated: true })
        expect(custEsc.data.conversation.parties.map((p: any) => p.type)).toEqual(["customer", "business", "sedra"])
        expect(JSON.stringify(custEsc.data)).not.toContain("Courier dispute")
        expect(custEsc.data.history.map((e: any) => [e.type, e.actor.type])).toEqual([["status", "customer"], ["escalation", "business"]])
        expect((await api.post(`/sedra/app/admin/helpdesk/conversations/${conv.id}/messages`, { text: "Sedra here, checking." }, H(ctx.admin))).status).toBe(200)
        expect((await api.get(`${cust}/conversations/${conv.id}`, C())).data.messages[0].sender).toMatchObject({ party: "sedra", display_name: "Sedra support" })

        // Sedra hands it back and loses access again.
        expect((await api.post(`/sedra/app/admin/helpdesk/conversations/${conv.id}/deescalate`, { reason: "Resolved with courier" }, H(ctx.admin))).status).toBe(200)
        expect((await api.get(`/sedra/app/admin/helpdesk/conversations/${conv.id}`, H(ctx.admin))).status).toBe(404)

        // The same Idempotency-Key with a different body is a conflict, for customers too; the same body replays.
        const k = { "idempotency-key": "cust-reply-1" }
        const first = await api.post(`${cust}/conversations/${conv.id}/messages`, { text: "Thanks" }, C(k))
        expect(first.status).toBe(200)
        const replay = await api.post(`${cust}/conversations/${conv.id}/messages`, { text: "Thanks" }, C(k))
        expect(replay.status).toBe(200)
        expect(replay.data.message.id).toBe(first.data.message.id)
        const clash = await api.post(`${cust}/conversations/${conv.id}/messages`, { text: "Something else" }, C(k))
        expect(clash.status).toBe(409)
        expect(clash.data.error.code).toBe("idempotency_conflict")

        // Another customer cannot read it.
        const c = getContainer()
        const [stranger] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email: "hd2-stranger@example.com", has_account: true }])
        const sai = await c.resolve(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "sedra_email", entity_id: "hd2-stranger@example.com", user_metadata: { email: "hd2-stranger@example.com", email_verified: true } }], app_metadata: { customer_id: stranger.id } } as any)
        const st = mintCustomerToken(c, stranger.id, (sai as any).id, "sedra_email").token
        expect((await api.get(`${cust}/conversations/${conv.id}`, H(st, { "x-publishable-api-key": ctx.pk }))).status).toBe(404)
        await triageIdle()
      })

      it("automatic answers are the owner's decision; Maryam answers simple questions, hands off follow-ups and pauses without credits", async () => {
        script = (task) => subjectOf(task).includes("refund")
          ? { structured: { category: "payment", priority: "normal", tags: ["refund_request"], intent: "refund_request", sensitive: true, needs_person: false, confidence: 0.95, reply: "We will refund you.", reply_language: "en", resolvable: true } }
          : { structured: { category: "order", priority: "normal", tags: ["where_is_my_order"], intent: "where_is_my_order", sensitive: false, needs_person: false, confidence: 0.92, reply: "Your order is being prepared.", reply_language: "en", resolvable: true } }

        // A manager cannot turn on automatic answers (nor AI at all).
        const denied = await api.post(`${biz()}/settings`, { ai: "auto", auto_resolve_categories: ["order"] }, H(ctx.mgr))
        expect(denied.status).toBe(403)
        expect(denied.data.error.details.reason).toBe("owner_required")
        // Money categories are never answered automatically.
        const money = await api.post(`${biz()}/settings`, { ai: "auto", auto_resolve_categories: ["order", "payment"] }, H(ctx.owner))
        expect(money.status).toBe(400)
        expect(money.data.error.details.reason).toBe("invalid_category")
        const set = await api.post(`${biz()}/settings`, { ai: "auto", auto_resolve_categories: ["order"] }, H(ctx.owner))
        expect(set.status).toBe(200)
        expect(set.data).toMatchObject({ ai: "auto", auto_resolve_categories: ["order"] })

        // A simple question: Maryam answers (labelled as AI) and resolves.
        const q = await api.post(`${cust}/conversations`, { subject: "Order status", category: "order", text: "When will it ship?", order_id: ctx.orderId }, C())
        expect(q.status).toBe(200)
        await triageIdle()
        let view = await api.get(`${cust}/conversations/${q.data.conversation.id}`, C())
        expect(view.data.conversation.status).toBe("resolved")
        expect(view.data.messages[0]).toMatchObject({ text: "Your order is being prepared.", sender: { party: "business", ai: true } })

        // A follow-up reopens it and goes to a person (one automatic answer per conversation).
        expect((await api.post(`${cust}/conversations/${q.data.conversation.id}/messages`, { text: "It still has not shipped" }, C())).status).toBe(200)
        await triageIdle()
        const b = await api.get(`${biz()}/conversations/${q.data.conversation.id}`, H(ctx.op))
        expect(b.data.conversation).toMatchObject({ status: "open", ai_state: "handoff_requested", ai_reason: "customer_replied_after_ai" })
        view = await api.get(`${cust}/conversations/${q.data.conversation.id}`, C())
        expect(view.data.messages.filter((m: any) => m.sender.ai)).toHaveLength(1)
        const access: any = getContainer().resolve(APP_ACCESS_MODULE)
        const notes = await access.listAppNotifications({ user_id: ctx.ownerId, type: "conversation" }, { take: 20 })
        expect(notes.map((x: any) => x.data?.kind)).toContain("conversation.handoff")

        // Money: never answered automatically and no draft; handed to a person.
        const r = await api.post(`${cust}/conversations`, { subject: "I want a refund", category: "other", text: "Please refund my order.", order_id: ctx.orderId }, C())
        await triageIdle()
        const rb = await api.get(`${biz()}/conversations/${r.data.conversation.id}`, H(ctx.op))
        expect(rb.data.conversation).toMatchObject({ status: "open", ai_state: "handoff_requested", ai_reason: "refund_or_money", suggestion: null })
        expect(rb.data.messages.filter((m: any) => m.sender.ai)).toHaveLength(0)

        // Credits exhausted: Maryam pauses, people answer as usual.
        await ctx.ledger.suspend("credit_safety_margin")
        const p = await api.post(`${cust}/conversations`, { subject: "Order status again", category: "order", text: "Any news?", order_id: ctx.orderId }, C())
        await triageIdle()
        const pb = await api.get(`${biz()}/conversations/${p.data.conversation.id}`, H(ctx.op))
        expect(pb.data.conversation).toMatchObject({ status: "open", ai_state: "paused", ai_reason: "credits_exhausted" })
        expect(pb.data.conversation.allowed_actions).toContain("resume_ai")

        // Every triage is audited as Maryam's work.
        const gov: any = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
        const rows = await gov.listAuditLogs({ tenant_id: ctx.biz.id, capability: "support.triage" }, { take: 20 })
        expect(rows.length).toBeGreaterThanOrEqual(4)
      })
    })
  },
})
