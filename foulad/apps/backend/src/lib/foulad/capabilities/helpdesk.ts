import { z } from "zod"
import { defineCapability } from "../registry"
import { businessViewer, createConversation, editMessage, getConversation, listConversations, sendMessage, updateConversation, CATEGORIES } from "../helpdesk"

/**
 * Helpdesk H1 (docs/contracts/helpdesk.md): the business's support conversations with Sedra administration. People with
 * the support.* permissions (support.view operator, support.reply operator, support.manage manager); AI assistants and
 * integrations hold no people permissions, so they are refused until Maryam drafts (H2). Vendor seats: no access.
 * Customer-authored and Sedra-authored text in results is untrusted content.
 */
const Id = z.string().min(3).max(64)
const Text = z.string().max(4000)
const AttIds = z.array(Id).max(5).optional()

defineCapability({
  name: "support.conversations.list",
  title: "List support conversations",
  description: "The business's support conversations with Sedra (Helpdesk), newest activity first, with unread counts. Filters: status open (default) | closed | all | <status>, assigned me | unassigned | <user id> | <specialist key>, unread, updated_since (ISO time). Paged with an opaque cursor. Beta.",
  action: "read", scope: "customers:read", minRole: "viewer", permission: "support.view", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ status: z.string().max(20).optional(), assigned: z.string().max(64).optional(), unread: z.boolean().optional(), updated_since: z.string().max(40).optional(), cursor: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).optional() }).strict(),
  handler: async (ctx, i) => listConversations(ctx.container, await businessViewer(ctx.container, ctx.actor, ctx.tenantId!), i),
})

defineCapability({
  name: "support.conversations.get",
  title: "Read a support conversation",
  description: "One support conversation with its history and messages (newest first, paged with messages_cursor). Beta.",
  action: "read", scope: "customers:read", minRole: "viewer", permission: "support.view", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ conversation_id: Id, messages_cursor: z.string().max(200).optional(), messages_limit: z.number().int().min(1).max(100).optional() }).strict(),
  handler: async (ctx, i) => getConversation(ctx.container, await businessViewer(ctx.container, ctx.actor, ctx.tenantId!), i.conversation_id, { cursor: i.messages_cursor, limit: i.messages_limit }),
})

defineCapability({
  name: "support.conversations.create",
  title: "Contact Sedra support",
  description: `Starts a support conversation with Sedra administration: subject (3-140), category (${Object.keys(CATEGORIES.business_sedra).join(", ")}), optional priority (low, normal, high, urgent; other than normal needs support.manage), the first message text (1-4000) and up to 5 uploaded attachment ids. Beta.`,
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ subject: z.string().max(140), category: z.string().max(40), priority: z.enum(["low", "normal", "high", "urgent"]).optional(), text: Text, attachment_ids: AttIds, previous_conversation_id: Id.optional() }).strict(),
  handler: async (ctx, i) => createConversation(ctx.container, await businessViewer(ctx.container, ctx.actor, ctx.tenantId!), i),
})

defineCapability({
  name: "support.messages.send",
  title: "Reply in a support conversation",
  description: "Sends a message in a support conversation: text (1-4000), visibility public (default; Sedra sees it) or internal (a note; in H1 shared with Sedra administration on business-Sedra conversations, never with customers), up to 5 uploaded attachment ids. A closed conversation refuses messages (409 conflict, reason conversation_closed). Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ conversation_id: Id, text: Text, visibility: z.enum(["public", "internal"]).optional(), attachment_ids: AttIds }).strict(),
  handler: async (ctx, i) => sendMessage(ctx.container, await businessViewer(ctx.container, ctx.actor, ctx.tenantId!), i.conversation_id, i),
})

defineCapability({
  name: "support.messages.update",
  title: "Edit or delete my support message",
  description: "Edits (text) or deletes (delete: true) one of my own messages within 15 minutes of sending (409 conflict, reason edit_window_closed after). Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true,
  input: z.object({ message_id: Id, text: Text.optional(), delete: z.boolean().optional() }).strict().refine((x) => x.delete === true || typeof x.text === "string", "Give text or delete: true"),
  handler: async (ctx, i) => editMessage(ctx.container, await businessViewer(ctx.container, ctx.actor, ctx.tenantId!), i.message_id, i),
})

defineCapability({
  name: "support.conversations.update",
  title: "Update a support conversation",
  description: "Changes status (allowed_next), priority, category (support.manage) or the assignee: { type: person | specialist, id }, \"me\" (take it; support.reply) or null (unassign; support.manage). if_updated_at refuses a stale change (409 conflict, reason stale_state). Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "support.reply", tenantScoped: true,
  input: z.object({
    conversation_id: Id,
    status: z.enum(["open", "pending", "resolved", "closed"]).optional(),
    priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
    category: z.string().max(40).optional(),
    assignee: z.union([z.literal("me"), z.null(), z.object({ type: z.enum(["person", "specialist"]), id: Id }).strict()]).optional(),
    reason: z.string().max(300).optional(),
    if_updated_at: z.string().max(40).optional(),
  }).strict(),
  handler: async (ctx, i) => updateConversation(ctx.container, await businessViewer(ctx.container, ctx.actor, ctx.tenantId!), i.conversation_id, i),
})
