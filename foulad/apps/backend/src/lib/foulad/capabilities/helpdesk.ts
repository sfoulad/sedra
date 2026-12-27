import { z } from "zod"
import { defineCapability } from "../registry"
import {
  AUTO_RESOLVABLE, CATEGORIES, TAGS, businessViewer, createConversation, discardDraft, editMessage, escalateConversation, getConversation,
  getHelpdeskSettings, listConversations, sendDraft, sendMessage, setConversationAi, setHelpdeskSettings, updateConversation, loadConversationFor,
} from "../helpdesk"
import { triageIdle, triageNow } from "../helpdesk-triage"

/**
 * Helpdesk (docs/contracts/helpdesk.md): the business's conversations with Sedra administration (business_sedra, H1)
 * and with its customers (customer_business, H2). People need the support.* permissions (support.view operator,
 * support.reply operator, support.manage manager; enabling automatic answers is the owner's). AI assistants and
 * integrations (MCP) have machine access to reading and to drafts only: a draft is visible to the business and a person
 * sends it; they never send, change, escalate or upload. Vendor seats: no access. Customer- and Sedra-authored text
 * in results is untrusted content.
 */
const Id = z.string().min(3).max(64)
const Text = z.string().max(4000)
const AttIds = z.array(Id).max(5).optional()
const Kind = z.enum(["business_sedra", "customer_business", "all"])
const v = (ctx: any) => businessViewer(ctx.container, ctx.actor, ctx.tenantId!)

defineCapability({
  name: "support.conversations.list",
  title: "List support conversations",
  description: "The business's Helpdesk conversations (with Sedra support and with customers), newest activity first, with unread counts. Filters: kind business_sedra | customer_business | all (default), status open (default) | closed | all | <status>, assigned me | unassigned | <user id> | <specialist key>, tag, ai_state active | handoff_requested | paused, escalated, unread, updated_since (ISO time). Paged with an opaque cursor. AI assistants can read. Beta.",
  action: "read", scope: "customers:read", minRole: "viewer", permission: "support.view", machineAccess: true, tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ kind: Kind.optional(), status: z.string().max(20).optional(), assigned: z.string().max(64).optional(), tag: z.string().max(40).optional(), ai_state: z.enum(["active", "handoff_requested", "paused"]).optional(), escalated: z.boolean().optional(), unread: z.boolean().optional(), updated_since: z.string().max(40).optional(), cursor: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).optional() }).strict(),
  handler: async (ctx, i) => listConversations(ctx.container, await v(ctx), i),
})

defineCapability({
  name: "support.conversations.get",
  title: "Read a support conversation",
  description: "One Helpdesk conversation with its history, Maryam's classification (triage) and suggested resolution, and messages (newest first, paged with messages_cursor). Drafts and internal notes are the business's own. AI assistants can read. Beta.",
  action: "read", scope: "customers:read", minRole: "viewer", permission: "support.view", machineAccess: true, tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ conversation_id: Id, messages_cursor: z.string().max(200).optional(), messages_limit: z.number().int().min(1).max(100).optional() }).strict(),
  handler: async (ctx, i) => getConversation(ctx.container, await v(ctx), i.conversation_id, { cursor: i.messages_cursor, limit: i.messages_limit }),
})

defineCapability({
  name: "support.conversations.create",
  title: "Start a support conversation",
  description: `Starts a conversation. kind business_sedra (default): with Sedra support; category ${Object.keys(CATEGORIES.business_sedra).join(", ")}. kind customer_business: with the customer of one of this business's orders (order_id required); category ${Object.keys(CATEGORIES.customer_business).join(", ")}. Subject 3-140, the first message text (1-4000), up to 5 uploaded attachment ids; a priority other than normal needs support.manage. Beta.`,
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ kind: z.enum(["business_sedra", "customer_business"]).optional(), order_id: Id.optional(), subject: z.string().max(140), category: z.string().max(40), priority: z.enum(["low", "normal", "high", "urgent"]).optional(), text: Text, attachment_ids: AttIds, previous_conversation_id: Id.optional() }).strict(),
  handler: async (ctx, i) => createConversation(ctx.container, await v(ctx), { ...i, idempotency_key: ctx.idempotencyKey }),
})

defineCapability({
  name: "support.messages.send",
  title: "Reply in a support conversation",
  description: "A person sends a message: text (1-4000), visibility public (default; the other parties see it) or internal (a note for the business; on business-Sedra conversations Sedra support sees it too; customers never), up to 5 uploaded attachment ids. An AI assistant's call always creates a draft (visibility draft) that a person sends or discards; it is never sent. A closed conversation refuses messages (409 conflict, reason conversation_closed). Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", machineAccess: true, tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ conversation_id: Id, text: Text, visibility: z.enum(["public", "internal"]).optional(), attachment_ids: AttIds }).strict(),
  handler: async (ctx, i) => sendMessage(ctx.container, await v(ctx), i.conversation_id, { ...i, idempotency_key: ctx.idempotencyKey }),
})

defineCapability({
  name: "support.messages.update",
  title: "Edit or delete my support message",
  description: "Edits (text) or deletes (delete: true) one of my own messages within 15 minutes of sending (409 conflict, reason edit_window_closed after). Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true,
  input: z.object({ message_id: Id, text: Text.optional(), delete: z.boolean().optional() }).strict().refine((x) => x.delete === true || typeof x.text === "string", "Give text or delete: true"),
  handler: async (ctx, i) => editMessage(ctx.container, await v(ctx), i.message_id, i),
})

defineCapability({
  name: "support.conversations.update",
  title: "Update a support conversation",
  description: `Changes status (allowed_next), priority, category, tags (${Object.keys(TAGS).length} fixed tags; support.manage) or the assignee: { type: person | specialist, id }, "me" (take it; support.reply) or null (unassign; support.manage). if_updated_at refuses a stale change (409 conflict, reason stale_state). Beta.`,
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true,
  inputAliases: { update_reason: "reason" },
  input: z.object({
    conversation_id: Id,
    status: z.enum(["open", "pending", "resolved", "closed"]).optional(),
    priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
    category: z.string().max(40).optional(),
    tags: z.array(z.string().max(40)).max(8).optional(),
    assignee: z.union([z.literal("me"), z.null(), z.object({ type: z.enum(["person", "specialist"]), id: Id }).strict()]).optional(),
    reason: z.string().max(300).optional(),
    if_updated_at: z.string().max(40).optional(),
  }).strict(),
  handler: async (ctx, i) => updateConversation(ctx.container, await v(ctx), i.conversation_id, i),
})

defineCapability({
  name: "support.conversations.escalate",
  title: "Escalate a customer conversation to Sedra support",
  description: "Brings Sedra support into a customer conversation (support.manage), with a reason (3-300 characters). The customer sees that Sedra support joined, not the reason. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.manage", tenantScoped: true,
  inputAliases: { escalation_reason: "reason" },
  input: z.object({ conversation_id: Id, reason: z.string().max(300) }).strict(),
  handler: async (ctx, i) => escalateConversation(ctx.container, await v(ctx), i.conversation_id, i),
})

defineCapability({
  name: "support.drafts.send",
  title: "Send a draft reply",
  description: "Sends Maryam's (or an assistant's) draft as my message, as written or with edited text. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ message_id: Id, text: Text.optional() }).strict(),
  handler: async (ctx, i) => sendDraft(ctx.container, await v(ctx), i.message_id, i),
})

defineCapability({
  name: "support.drafts.discard",
  title: "Discard a draft reply",
  description: "Discards a draft; nothing is sent. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true,
  input: z.object({ message_id: Id }).strict(),
  handler: async (ctx, i) => discardDraft(ctx.container, await v(ctx), i.message_id),
})

defineCapability({
  name: "support.ai.set",
  title: "Pause or resume Maryam on a conversation",
  description: "state paused: Maryam stops classifying answers and drafting on this conversation; active: she resumes. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true,
  input: z.object({ conversation_id: Id, state: z.enum(["paused", "active"]) }).strict(),
  handler: async (ctx, i) => setConversationAi(ctx.container, await v(ctx), i.conversation_id, i.state),
})

defineCapability({
  name: "support.conversations.triage",
  title: "Ask Maryam to classify a conversation again",
  description: "Re-runs Maryam's classification, tagging, prioritization and suggested resolution on one customer conversation now (a draft at most; never an automatic answer). Uses the business's AI credits when AI is available; otherwise Core's rules. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ conversation_id: Id }).strict(),
  handler: async (ctx, i) => {
    const conv = await loadConversationFor(ctx.container, await v(ctx), i.conversation_id)
    await triageIdle(conv.id)
    return { conversation_id: conv.id, triage: await triageNow(ctx.container, conv.id, { force: true }) }
  },
})

defineCapability({
  name: "support.settings.get",
  returnsUntrustedContent: true,
  title: "Helpdesk AI setting",
  description: `Maryam on customer conversations: ai off | draft (default: she classifies and drafts, a person sends) | auto (she also answers simple questions herself in auto_resolve_categories, from ${AUTO_RESOLVABLE.join(", ")}; owner-authorized). Beta.`,
  action: "read", scope: "customers:read", minRole: "viewer", permission: "support.view", tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => getHelpdeskSettings(ctx.container, await v(ctx)),
})

defineCapability({
  name: "support.settings.set",
  title: "Change the Helpdesk AI setting",
  description: `Sets ai (off | draft | auto) and auto_resolve_categories (subset of ${AUTO_RESOLVABLE.join(", ")}; payment and return are never answered automatically). support.manage; default off. Turning on draft or auto, or adding a category, is the business owner's explicit opt-in because it spends AI credits (403 forbidden, reason owner_required); turning it off is open to managers. Beta.`,
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.manage", tenantScoped: true,
  input: z.object({ ai: z.enum(["off", "draft", "auto"]).optional(), auto_resolve_categories: z.array(z.string().max(40)).max(10).optional() }).strict(),
  handler: async (ctx, i) => setHelpdeskSettings(ctx.container, await v(ctx), i),
})
