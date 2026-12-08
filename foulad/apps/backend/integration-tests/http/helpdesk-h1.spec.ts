import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(300 * 1000)

/**
 * Helpdesk H1 (docs/contracts/helpdesk.md): business <-> Sedra administration conversations. Permission keys
 * (operator may view and reply, not assign or close; manager may), tenant isolation, internal notes, lifecycle,
 * reopen on a new business message, attachments, unread and inbox notifications, Sedra shown as "Sedra support".
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Helpdesk H1", () => {
      const ctx: Record<string, any> = {}
      let n = 0
      const H = (token: string, extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${token}`, "idempotency-key": `k-${++n}`, ...extra }, validateStatus: () => true })
      const user = async (email: string, first_name?: string) => {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email, first_name }] } as any })
        return result[0].id as string
      }
      const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF").toString("base64")
      const PDF_JS = Buffer.from("%PDF-1.4\n1 0 obj << /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >> endobj\n%%EOF").toString("base64")

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        ctx.biz = (await provisionTenant(c, { handle: "hd-shop", name: "HD Shop" })).tenant
        ctx.other = (await provisionTenant(c, { handle: "hd-other", name: "HD Other" })).tenant
        ctx.ownerId = await user("hd-owner@sedra.test", "Khalid")
        ctx.opId = await user("hd-op@sedra.test", "Omar")
        ctx.viewerId = await user("hd-viewer@sedra.test")
        ctx.adminId = await user("hd-admin@sedra.test", "Admin")
        await tenants.createTenantMembers([
          { tenant_id: ctx.biz.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" },
          { tenant_id: ctx.biz.id, actor_type: "user", actor_id: ctx.opId, role: "operator" },
          { tenant_id: ctx.biz.id, actor_type: "user", actor_id: ctx.viewerId, role: "viewer" },
        ])
        await tenants.createPlatformAdmins({ user_id: ctx.adminId })
        ctx.owner = (await issueSession(c, ctx.ownerId, "email")).access_token
        ctx.op = (await issueSession(c, ctx.opId, "email")).access_token
        ctx.viewer = (await issueSession(c, ctx.viewerId, "email")).access_token
        ctx.admin = (await issueSession(c, ctx.adminId, "email")).access_token
      })

      const base = () => `/sedra/app/businesses/${ctx.biz.id}/helpdesk`

      it("a business contacts Sedra; Sedra answers as Sedra support; lifecycle, notes, unread and notifications", async () => {
        const up = await api.post(`/sedra/app/helpdesk/attachments?tenant_id=${ctx.biz.id}`, { filename: "receipt.pdf", content_type: "application/pdf", data_base64: PDF }, H(ctx.op))
        expect(up.status).toBe(200)
        const created = await api.post(`${base()}/conversations`, { subject: "Publishing fails", category: "website", text: "We tried twice.", attachment_ids: [up.data.attachment.id] }, H(ctx.op))
        expect(created.status).toBe(200)
        const conv = created.data.conversation
        expect(conv).toMatchObject({ kind: "business_sedra", status: "open", priority: "normal", category: { id: "website" }, message_count: 1, unread: 0 })
        expect(conv.allowed_actions).toEqual(expect.arrayContaining(["reply", "note"]))
        expect(conv.allowed_actions).not.toContain("close")
        expect(created.data.messages[0].attachments[0]).toMatchObject({ filename: "receipt.pdf", content_type: "application/pdf" })

        // Sedra administration sees it in its queue (platform context) and was notified.
        const queue = await api.get(`/sedra/app/admin/helpdesk/conversations`, H(ctx.admin))
        expect(queue.status).toBe(200)
        expect(queue.data.conversations.map((x: any) => x.id)).toContain(conv.id)
        expect(queue.data.conversations[0].unread).toBe(1)
        const access: any = getContainer().resolve(APP_ACCESS_MODULE)
        const adminNotes = await access.listAppNotifications({ user_id: ctx.adminId, type: "helpdesk_admin" }, { take: 5 })
        expect(adminNotes[0]?.data).toMatchObject({ conversation_id: conv.id, kind: "conversation.new" })
        expect(adminNotes[0].requires_action).toBe(true)

        // The admin downloads the file, replies, and adds a Sedra-only note.
        const file = await api.get(`/sedra/app/admin/helpdesk/attachments/${up.data.attachment.id}`, H(ctx.admin))
        expect(file.status).toBe(200)
        expect((await api.post(`/sedra/app/admin/helpdesk/conversations/${conv.id}/messages`, { text: "Looking now." }, H(ctx.admin))).status).toBe(200)
        expect((await api.post(`/sedra/app/admin/helpdesk/conversations/${conv.id}/messages`, { text: "Known issue 12.", visibility: "sedra_internal" }, H(ctx.admin))).status).toBe(200)

        // The business sees "Sedra support", not the admin, and never the Sedra note; one unread; a notification.
        const list = await api.get(`${base()}/conversations`, H(ctx.owner))
        expect(list.data.conversations[0]).toMatchObject({ id: conv.id, unread: 1, last_message_preview: "Looking now." })
        const got = await api.get(`${base()}/conversations/${conv.id}`, H(ctx.owner))
        expect(got.data.messages.map((m: any) => m.text)).toEqual(["Looking now.", "We tried twice."])
        expect(got.data.messages[0].sender).toMatchObject({ party: "sedra", type: "sedra", id: null, display_name: "Sedra support" })
        const bizNotes = await access.listAppNotifications({ user_id: ctx.ownerId, type: "conversation" }, { take: 5 })
        expect(bizNotes[0]?.data).toMatchObject({ conversation_id: conv.id, specialist: "support", kind: "conversation.message" })
        expect(bizNotes[0].read_at).toBeNull()
        expect((await api.post(`${base()}/conversations/${conv.id}/read`, {}, H(ctx.owner))).status).toBe(200)
        expect((await api.get(`${base()}/conversations`, H(ctx.owner))).data.conversations[0].unread).toBe(0)
        expect((await api.post(`/sedra/app/admin/helpdesk/conversations/${conv.id}/read`, {}, H(ctx.admin))).status).toBe(200)
        const adminRead = (await access.listAppNotifications({ id: adminNotes[0].id }, { take: 1 }))[0]
        expect(adminRead).toMatchObject({ requires_action: false })
        expect(adminRead.read_at).not.toBeNull()
        expect((await access.listAppNotifications({ id: bizNotes[0].id }, { take: 1 }))[0].read_at).not.toBeNull()

        // A business note is visible to Sedra (business_sedra) but marked internal.
        expect((await api.post(`${base()}/conversations/${conv.id}/messages`, { text: "Ask Sara", visibility: "internal" }, H(ctx.owner))).status).toBe(200)
        const adminView = await api.get(`/sedra/app/admin/helpdesk/conversations/${conv.id}`, H(ctx.admin))
        expect(adminView.data.messages.map((m: any) => [m.text, m.visibility])).toEqual(expect.arrayContaining([["Ask Sara", "internal"], ["Known issue 12.", "sedra_internal"]]))
        expect(adminView.data.messages.find((m: any) => m.text === "We tried twice.").sender).toMatchObject({ party: "business", display_name: "Omar" })

        // Operator cannot close (support.manage); manager-level (owner) can; Sedra resolves; a business message reopens it.
        const opClose = await api.post(`${base()}/conversations/${conv.id}`, { status: "closed" }, H(ctx.op))
        expect(opClose.status).toBe(403)
        expect(opClose.data.error.details.permission).toBe("support.manage")
        expect((await api.post(`${base()}/conversations/${conv.id}`, { assignee: "me" }, H(ctx.op))).data.conversation.assignee).toMatchObject({ type: "person", id: ctx.opId, display_name: "Omar" })
        expect((await api.post(`/sedra/app/admin/helpdesk/conversations/${conv.id}`, { status: "resolved" }, H(ctx.admin))).data.conversation.status).toBe("resolved")
        const bad = await api.post(`/sedra/app/admin/helpdesk/conversations/${conv.id}`, { status: "pending" }, H(ctx.admin))
        expect(bad.status).toBe(409)
        expect(bad.data.error.details).toMatchObject({ reason: "invalid_transition", current_status: "resolved", allowed_next: ["open", "closed"] })
        await api.post(`${base()}/conversations/${conv.id}/messages`, { text: "Still failing" }, H(ctx.op))
        const reopened = await api.get(`${base()}/conversations/${conv.id}`, H(ctx.owner))
        expect(reopened.data.conversation.status).toBe("open")
        expect(reopened.data.history.map((h: any) => h.to).filter(Boolean)).toEqual(expect.arrayContaining(["open", "resolved"]))
        expect(reopened.data.history.find((h: any) => h.to === "resolved").actor).toMatchObject({ type: "sedra", display_name: "Sedra support" })
        expect((await api.post(`${base()}/conversations/${conv.id}`, { status: "closed" }, H(ctx.owner))).data.conversation.status).toBe("closed")
        const closed = await api.post(`${base()}/conversations/${conv.id}/messages`, { text: "Hello?" }, H(ctx.op))
        expect(closed.status).toBe(409)
        expect(closed.data.error.details.reason).toBe("conversation_closed")

        // Audit: business writes go through the governed pipeline.
        const gov: any = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
        const rows = await gov.listAuditLogs({ tenant_id: ctx.biz.id, capability: "support.messages.send", status: "success" }, { take: 10 })
        expect(rows.length).toBeGreaterThan(0)
      })

      it("isolation, permissions, attachments and idempotency", async () => {
        // A viewer has no support.view by default; another business cannot see the conversation.
        expect((await api.get(`${base()}/conversations`, H(ctx.viewer))).status).toBe(403)
        const c1 = await api.post(`${base()}/conversations`, { subject: "Billing question", category: "billing", text: "Hi" }, H(ctx.owner, { "idempotency-key": "same-1" }))
        const again = await api.post(`${base()}/conversations`, { subject: "Billing question", category: "billing", text: "Hi" }, H(ctx.owner, { "idempotency-key": "same-1" }))
        expect(again.data.conversation.id).toBe(c1.data.conversation.id)
        expect((await api.get(`/sedra/app/businesses/${ctx.other.id}/helpdesk/conversations/${c1.data.conversation.id}`, H(ctx.owner))).status).toBe(403)
        // Unknown category, unsafe PDF, wrong type.
        expect((await api.post(`${base()}/conversations`, { subject: "Xyz", category: "nope", text: "a" }, H(ctx.owner))).data.error.details.reason).toBe("invalid_category")
        const unsafe = await api.post(`/sedra/app/helpdesk/attachments?tenant_id=${ctx.biz.id}`, { filename: "x.pdf", data_base64: PDF_JS }, H(ctx.owner))
        expect(unsafe.status).toBe(422)
        expect(unsafe.data.error.details.reason).toBe("unsafe_content")
        expect((await api.post(`/sedra/app/helpdesk/attachments?tenant_id=${ctx.biz.id}`, { filename: "x.txt", data_base64: Buffer.from("hello").toString("base64") }, H(ctx.owner))).data.error.details.reason).toBe("type_not_allowed")
        // Someone else's unsent upload cannot be attached.
        const up = await api.post(`/sedra/app/helpdesk/attachments?tenant_id=${ctx.biz.id}`, { filename: "a.pdf", data_base64: PDF }, H(ctx.op))
        const steal = await api.post(`${base()}/conversations/${c1.data.conversation.id}/messages`, { text: "x", attachment_ids: [up.data.attachment.id] }, H(ctx.owner))
        expect(steal.status).toBe(422)
        // Edit own message within 15 minutes; not someone else's.
        const sent = await api.post(`${base()}/conversations/${c1.data.conversation.id}/messages`, { text: "typo" }, H(ctx.op))
        expect((await api.post(`${base()}/messages/${sent.data.message.id}`, { text: "fixed" }, H(ctx.op))).data.message).toMatchObject({ text: "fixed" })
        expect((await api.post(`${base()}/messages/${sent.data.message.id}`, { delete: true }, H(ctx.owner))).status).toBe(403)
        // Not a platform admin: no admin queue. Platform admin in Merchant View: refused.
        expect((await api.get(`/sedra/app/admin/helpdesk/conversations`, H(ctx.owner))).status).toBe(403)
        expect((await api.get(`/sedra/app/admin/helpdesk/conversations`, H(ctx.admin, { "x-sedra-context": "merchant" }))).status).toBe(403)
        // Catalog.
        const cat = await api.get(`/sedra/app/helpdesk/catalog`, H(ctx.op))
        expect(cat.data.priorities.map((p: any) => p.id)).toEqual(["low", "normal", "high", "urgent"])
        expect(cat.data.categories.business_sedra.map((x: any) => x.id)).toContain("website")
      })

      it("the same Idempotency-Key with a different request is a conflict, on every side", async () => {
        const K = (token: string, key: string) => H(token, { "idempotency-key": key })
        const c1 = await api.post(`${base()}/conversations`, { subject: "Refund question", category: "billing", text: "Hi" }, K(ctx.owner, "idem-create-1"))
        expect(c1.status).toBe(200)
        const otherBody = await api.post(`${base()}/conversations`, { subject: "Another topic", category: "billing", text: "Hi" }, K(ctx.owner, "idem-create-1"))
        expect(otherBody.status).toBe(409)
        expect(otherBody.data.error.code).toBe("idempotency_conflict")
        const id = c1.data.conversation.id
        // Business send: same body replays, different body conflicts (also across operations).
        const s1 = await api.post(`${base()}/conversations/${id}/messages`, { text: "one" }, K(ctx.owner, "idem-send-1"))
        const s2 = await api.post(`${base()}/conversations/${id}/messages`, { text: "one" }, K(ctx.owner, "idem-send-1"))
        expect(s2.status).toBe(200)
        expect(s2.data.message.id).toBe(s1.data.message.id)
        expect((await api.post(`${base()}/conversations/${id}/messages`, { text: "two" }, K(ctx.owner, "idem-send-1"))).data.error.code).toBe("idempotency_conflict")
        // Sedra administration: send, update and upload.
        const a1 = await api.post(`/sedra/app/admin/helpdesk/conversations/${id}/messages`, { text: "We are on it" }, K(ctx.admin, "idem-admin-1"))
        const a2 = await api.post(`/sedra/app/admin/helpdesk/conversations/${id}/messages`, { text: "We are on it" }, K(ctx.admin, "idem-admin-1"))
        expect(a2.data).toMatchObject({ already: true, message: { id: a1.data.message.id } })
        const a3 = await api.post(`/sedra/app/admin/helpdesk/conversations/${id}/messages`, { text: "Something else" }, K(ctx.admin, "idem-admin-1"))
        expect(a3.status).toBe(409)
        expect(a3.data.error.code).toBe("idempotency_conflict")
        expect((await api.post(`/sedra/app/admin/helpdesk/conversations/${id}`, { priority: "high" }, K(ctx.admin, "idem-admin-2"))).status).toBe(200)
        expect((await api.post(`/sedra/app/admin/helpdesk/conversations/${id}`, { priority: "low" }, K(ctx.admin, "idem-admin-2"))).status).toBe(409)
        const u1 = await api.post(`/sedra/app/helpdesk/attachments?tenant_id=${ctx.biz.id}`, { filename: "a.pdf", data_base64: PDF }, K(ctx.owner, "idem-up-1"))
        const u2 = await api.post(`/sedra/app/helpdesk/attachments?tenant_id=${ctx.biz.id}`, { filename: "a.pdf", data_base64: PDF }, K(ctx.owner, "idem-up-1"))
        expect(u2.data.attachment.id).toBe(u1.data.attachment.id)
        expect((await api.post(`/sedra/app/helpdesk/attachments?tenant_id=${ctx.biz.id}`, { filename: "b.pdf", data_base64: PDF }, K(ctx.owner, "idem-up-1"))).status).toBe(409)
      })
    })
  },
})
