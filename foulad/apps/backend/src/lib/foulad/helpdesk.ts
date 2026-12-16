import crypto from "crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { HELPDESK_MODULE } from "../../modules/helpdesk"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { notifyUsers } from "./push"
import { hasPermission } from "./permissions"
import { vendorScopeIn, type Actor } from "./authz"
import { seesTestBusinesses, testTenantIds } from "./qa-visibility"
import { stableHash } from "./keys"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { getOrder } from "./account-center"
import { TenantScope } from "./scope"
import { sendEmail } from "./email"
import { writeTenantSettingKeys } from "./tenant-settings"

/**
 * Helpdesk (docs/contracts/helpdesk.md).
 * H1: conversations between a business and Sedra administration (kind business_sedra), internal notes, assignment,
 * status lifecycle, attachments, unread and inbox notifications.
 * H2: conversations between a customer and a business (kind customer_business, storefront account pages), escalation
 * to Sedra administration on the same conversation, Maryam (triage, drafts, authorized automatic resolution and
 * handoff, helpdesk-triage.ts), tags, per-business AI setting, AI assistants through MCP (read and drafts only).
 * Usernames are H3.
 *
 * Three parties call this module: a business member (party "business", through governed capabilities, permission keys
 * support.view / support.reply / support.manage; an AI assistant acts as the business with read and draft access only),
 * Sedra administration (party "sedra", /sedra/app/admin routes in the platform context) and a customer (party
 * "customer", /sedra/customer routes with a customer session). The Sedra side is shown as "Sedra support"; business staff
 * are shown to customers as the business; customers are shown by display name only.
 */
type C = any
type L = { en: string; ar: string }

export type Party = "business" | "sedra" | "customer"
export type Viewer = { party: Party; actor: Actor; tenantId?: string; tenant?: { id: string; settings?: any }; customerId?: string }
/** People act through sessions; AI assistants and integrations (MCP) act as the business with read and draft access. */
const isMachine = (v: Viewer) => v.party === "business" && v.actor.type !== "user"

export const STATUSES: Record<string, { label: L; open: boolean; next: string[] }> = {
  open: { label: { en: "Open", ar: "مفتوحة" }, open: true, next: ["pending", "resolved", "closed"] },
  pending: { label: { en: "Waiting for reply", ar: "بانتظار الرد" }, open: true, next: ["open", "resolved", "closed"] },
  resolved: { label: { en: "Resolved", ar: "تم الحل" }, open: false, next: ["open", "closed"] },
  closed: { label: { en: "Closed", ar: "مغلقة" }, open: false, next: ["open"] },
}
export const PRIORITIES: Record<string, { label: L; order: number }> = {
  low: { label: { en: "Low", ar: "منخفضة" }, order: 1 },
  normal: { label: { en: "Normal", ar: "عادية" }, order: 2 },
  high: { label: { en: "High", ar: "عالية" }, order: 3 },
  urgent: { label: { en: "Urgent", ar: "عاجلة" }, order: 4 },
}
export const CATEGORIES: Record<"customer_business" | "business_sedra", Record<string, L>> = {
  customer_business: {
    order: { en: "Order", ar: "الطلب" }, delivery: { en: "Delivery", ar: "التوصيل" }, payment: { en: "Payment", ar: "الدفع" },
    product: { en: "Product", ar: "المنتج" }, return: { en: "Return", ar: "الإرجاع" }, booking: { en: "Booking", ar: "الحجز" }, other: { en: "Other", ar: "أخرى" },
  },
  business_sedra: {
    account: { en: "Account", ar: "الحساب" }, billing: { en: "Billing", ar: "الفوترة" }, website: { en: "Website", ar: "الموقع" },
    payments: { en: "Payments", ar: "المدفوعات" }, orders: { en: "Orders", ar: "الطلبات" }, marketplace: { en: "Marketplace", ar: "السوق" },
    technical: { en: "Technical", ar: "تقني" }, other: { en: "Other", ar: "أخرى" },
  },
}
export const SEDRA_SUPPORT_NAME = "Sedra support"
const RESOLVED_AUTO_CLOSE_MS = 7 * 864e5
const REOPEN_WINDOW_MS = 30 * 864e5
const EDIT_WINDOW_MS = 15 * 60 * 1000
const PREVIEW_CHARS = 120
const TEXT_MAX = 4000
const HISTORY_MAX = 200
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
export const ATTACHMENTS_PER_MESSAGE = 5
const ATTACHMENT_UNSENT_TTL_MS = 24 * 3600 * 1000

export function helpdeskCatalog() {
  const list = (o: Record<string, L>) => Object.entries(o).map(([id, label]) => ({ id, label }))
  return {
    categories: { customer_business: list(CATEGORIES.customer_business), business_sedra: list(CATEGORIES.business_sedra) },
    priorities: Object.entries(PRIORITIES).map(([id, p]) => ({ id, label: p.label, order: p.order })),
    statuses: Object.entries(STATUSES).map(([id, s]) => ({ id, label: s.label, open: s.open })),
  }
}

const svc = (c: C) => c.resolve(HELPDESK_MODULE)
const now = () => new Date()
const ms = (d: any) => (d ? new Date(d).getTime() : 0)

/* ------------------------------------------------------------------ permissions */

type Perms = { view: boolean; reply: boolean; manage: boolean; draft: boolean }
function permsOf(v: Viewer): Perms {
  if (v.party === "sedra") return { view: true, reply: true, manage: true, draft: false }
  if (v.party === "customer") return { view: true, reply: true, manage: false, draft: false }
  const t = v.tenant!
  // Vendor seats have no Helpdesk access (Q13.2).
  if (vendorScopeIn(v.actor, t.id)) return { view: false, reply: false, manage: false, draft: false }
  // AI assistants (scope-checked by the pipeline): read, and write drafts that a person sends (Q13.1).
  if (isMachine(v)) return { view: true, reply: false, manage: false, draft: true }
  const reply = hasPermission(v.actor, t, "support.reply")
  return { view: hasPermission(v.actor, t, "support.view"), reply, manage: hasPermission(v.actor, t, "support.manage"), draft: reply }
}
function need(p: Perms, key: keyof Perms) {
  if (!p[key]) throw new FouladError("forbidden", `You do not have the "support.${key}" permission in this business`, { reason: "missing_permission", permission: `support.${key}` })
}

/* ------------------------------------------------------------------ visibility */

/**
 * Message visibilities a party may read (Q1.4). Customers read public messages only. The business reads its notes and
 * Maryam's drafts (never Sedra's notes). Sedra reads business notes on business_sedra only; on an escalated customer
 * conversation it reads public messages and its own notes.
 */
function visibleTo(party: Party, kind: string): string[] {
  if (party === "customer") return ["public"]
  if (party === "sedra") return kind === "business_sedra" ? ["public", "internal", "sedra_internal"] : ["public", "sedra_internal"]
  return ["public", "internal", "draft"]
}

async function loadConversation(c: C, v: Viewer, id: string) {
  const [conv] = await svc(c).listHelpdeskConversations({ id }, { take: 1 })
  if (!conv) throw new FouladError("not_found", "Conversation not found")
  if (v.party === "business" && conv.tenant_id !== v.tenantId) throw new FouladError("not_found", "Conversation not found")
  if (v.party === "sedra" && !(await seesTestBusinesses(c, v.actor)) && (await testTenantIds(c)).includes(conv.tenant_id)) throw new FouladError("not_found", "Conversation not found")
  // A customer reaches only their own customer conversations (in this store, when the request names one).
  if (v.party === "customer" && (conv.kind !== "customer_business" || conv.customer_id !== v.customerId || (v.tenantId && conv.tenant_id !== v.tenantId))) throw new FouladError("not_found", "Conversation not found")
  // Sedra administration reaches a customer conversation only while it is escalated (Q5.1).
  if (v.party === "sedra" && conv.kind === "customer_business" && !conv.escalated) throw new FouladError("not_found", "Conversation not found")
  if (!["business_sedra", "customer_business"].includes(conv.kind)) throw new FouladError("not_found", "Conversation not found")
  return autoClose(c, conv)
}

/** Q2.3: resolved closes automatically after 7 days without messages (applied when the conversation is next read). */
async function autoClose(c: C, conv: any) {
  if (conv.status === "resolved" && Date.now() - ms(conv.last_message_at) > RESOLVED_AUTO_CLOSE_MS) {
    const history = pushHistory(conv.history, { type: "status", from: "resolved", to: "closed", at: now().toISOString(), actor: { type: "system", id: null, display_name: null }, reason: "auto_close" })
    return svc(c).updateHelpdeskConversations({ id: conv.id, status: "closed", status_changed_at: now(), history })
  }
  return conv
}

function pushHistory(h: any, entry: Record<string, any>) {
  const arr = Array.isArray(h) ? [...h] : []
  arr.push(entry)
  return arr.slice(-HISTORY_MAX)
}

/* ------------------------------------------------------------------ names */

async function personNames(c: C, ids: string[]) {
  const out = new Map<string, string>()
  const unique = [...new Set(ids.filter(Boolean))]
  if (!unique.length) return out
  try {
    for (const u of await c.resolve(Modules.USER).listUsers({ id: unique }, { take: unique.length, select: ["id", "first_name", "last_name", "metadata"] })) {
      const dn = (u.metadata as any)?.sedra_profile?.display_name
      const n = (typeof dn === "string" && dn.trim()) || [u.first_name, u.last_name].filter((x: any) => typeof x === "string" && x.trim()).join(" ").trim()
      if (n) out.set(u.id, n.slice(0, 80))
    }
  } catch { /* names are cosmetic */ }
  return out
}

async function businessName(c: C, tenantId: string) {
  const [t] = await c.resolve(TENANT_MODULE).listTenants({ id: tenantId }, { take: 1 })
  return (t?.name as string) ?? null
}

/* ------------------------------------------------------------------ views */

function allowedNext(conv: any) {
  const next = STATUSES[conv.status]?.next ?? []
  if (conv.status === "closed" && Date.now() - ms(conv.status_changed_at ?? conv.updated_at) > REOPEN_WINDOW_MS) return []
  return next
}

/** Q5.3: a customer may escalate after 48 hours without a business reply to their last message. */
export const CUSTOMER_ESCALATION_WAIT_MS = 48 * 3600 * 1000
function customerMayEscalate(conv: any) {
  if (conv.kind !== "customer_business" || conv.escalated || conv.status === "closed" || !conv.last_customer_message_at) return false
  if (ms(conv.last_business_reply_at) > ms(conv.last_customer_message_at)) return false
  return Date.now() - ms(conv.last_customer_message_at) >= CUSTOMER_ESCALATION_WAIT_MS
}

function allowedActions(conv: any, p: Perms, v: Viewer) {
  const out: string[] = []
  const closed = conv.status === "closed"
  if (v.party === "customer") {
    if (!closed) out.push("reply")
    if (customerMayEscalate(conv)) out.push("escalate")
    return out
  }
  if (isMachine(v)) return closed ? [] : ["draft"]
  if (conv.kind === "customer_business" && v.party === "business") {
    if (p.manage && !conv.escalated && !closed) out.push("escalate")
    if (p.reply && conv.ai_state) out.push(conv.ai_state === "paused" ? "resume_ai" : "pause_ai")
  }
  if (v.party === "sedra" && conv.kind === "customer_business" && conv.escalated) out.push("deescalate")
  if (p.reply && !closed) out.push("reply", "note")
  if (p.manage) {
    out.push("assign")
    const next = allowedNext(conv)
    if (next.length) out.push("change_status")
    out.push("change_priority", "change_category")
    if (!closed) out.push("close")
    if (!STATUSES[conv.status].open && next.includes("open")) out.push("reopen")
    if (v.party === "business") out.push("change_tags")
  } else if (p.reply && !closed) out.push("assign")
  return out
}

function assigneeView(conv: any, v: Viewer, names: Map<string, string>) {
  if (v.party === "sedra" && conv.sedra_assignee_id) return { type: "person", id: conv.sedra_assignee_id, display_name: names.get(conv.sedra_assignee_id) ?? null, side: "sedra" }
  if (!conv.assignee_type) return null
  if (conv.assignee_type === "specialist") return { type: "specialist", id: conv.assignee_id, display_name: null }
  if (conv.assignee_type === "sedra") return { type: "sedra", id: null, display_name: SEDRA_SUPPORT_NAME }
  return { type: "person", id: conv.assignee_id, display_name: names.get(conv.assignee_id) ?? null }
}

async function customerName(c: C, customerId: string | null) {
  if (!customerId) return null
  try {
    const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1, select: ["id", "first_name", "last_name"] })
    const n = [cu?.first_name, cu?.last_name].filter((x: any) => typeof x === "string" && x.trim()).join(" ").trim()
    return n ? n.slice(0, 80) : "Customer"
  } catch { return "Customer" }
}

const isoOrNull = (d: any) => (d ? new Date(d).toISOString() : null)

async function conversationView(c: C, v: Viewer, conv: any, unread: number, names?: Map<string, string>, bizName?: string | null) {
  const p = permsOf(v)
  const nm = names ?? (await personNames(c, [conv.assignee_type === "person" ? conv.assignee_id : null, v.party === "sedra" ? conv.sedra_assignee_id : null]))
  const bn = bizName === undefined ? await businessName(c, conv.tenant_id) : bizName
  const lastAt = v.party === "sedra" ? conv.last_message_at : conv.last_public_at ?? conv.last_message_at
  const parties: any[] = [{ type: "business", id: conv.tenant_id, display_name: bn, username: null, avatar: { media_id: null } }]
  if (conv.kind === "customer_business") parties.unshift({ type: "customer", id: v.party === "customer" ? conv.customer_id : conv.customer_id, display_name: await customerName(c, conv.customer_id), username: await require("./usernames").usernameOf(c, "customer", conv.customer_id), avatar: { media_id: null } })
  if (conv.kind === "business_sedra" || conv.escalated) parties.push({ type: "sedra", id: null, display_name: SEDRA_SUPPORT_NAME, username: null, avatar: { media_id: null } })
  if (v.party === "customer") {
    // Customers see the conversation, the business as a whole, and that Sedra joined; nothing internal (Q5.2, Q10).
    return {
      id: conv.id, kind: conv.kind, subject: conv.subject, status: conv.status, status_label: STATUSES[conv.status].label,
      category: { id: conv.category, label: (CATEGORIES as any)[conv.kind]?.[conv.category] ?? { en: conv.category, ar: conv.category } },
      escalated: !!conv.escalated, business: { id: conv.tenant_id, display_name: bn }, parties,
      links: { order_id: conv.links?.order_id ?? null }, created_at: conv.created_at, updated_at: conv.updated_at, last_message_at: lastAt,
      last_message_preview: conv.last_public_preview ?? null, unread, allowed_actions: allowedActions(conv, p, v),
    }
  }
  const sideInfo = v.party === "business" || v.party === "sedra"
  return {
    id: conv.id, kind: conv.kind, subject: conv.subject,
    status: conv.status, status_label: STATUSES[conv.status].label,
    category: { id: conv.category, label: (CATEGORIES as any)[conv.kind]?.[conv.category] ?? { en: conv.category, ar: conv.category } },
    priority: conv.priority, priority_label: PRIORITIES[conv.priority].label,
    escalated: !!conv.escalated, tenant_id: conv.tenant_id,
    parties,
    assignee: assigneeView(conv, v, nm),
    tags: (Array.isArray(conv.tags) ? conv.tags : []).map((t: string) => ({ id: t, label: TAGS[t] ?? { en: t, ar: t } })),
    ai_state: v.party === "business" ? conv.ai_state ?? null : null,
    ai_reason: v.party === "business" ? conv.ai_reason ?? null : null,
    escalation: sideInfo && conv.escalation ? { at: conv.escalation.at, by: conv.escalation.by?.party ?? null, reason: conv.escalation.reason ?? null, deescalated_at: conv.escalation.deescalated_at ?? null } : null,
    triage: sideInfo && conv.triage ? triageView(conv.triage) : null,
    suggestion: v.party === "business" && conv.suggestion ? { text: conv.suggestion.text ?? null, confidence: conv.suggestion.confidence ?? null, source: conv.suggestion.source ?? null, at: conv.suggestion.at ?? null, draft_message_id: conv.suggestion.draft_message_id ?? null } : null,
    links: { order_id: conv.links?.order_id ?? null, customer_request_id: conv.links?.customer_request_id ?? null, previous_conversation_id: conv.links?.previous_conversation_id ?? null },
    created_at: conv.created_at, updated_at: conv.updated_at, last_message_at: lastAt,
    last_message_preview: conv.last_public_preview ?? null,
    message_count: conv.message_count,
    unread,
    // Additive (Maryam intelligence): response clocks for the business and Sedra, never for the customer. Null until the first such message.
    last_customer_message_at: isoOrNull(conv.last_customer_message_at), last_business_reply_at: isoOrNull(conv.last_business_reply_at), status_changed_at: isoOrNull(conv.status_changed_at),
    due_at: null, breached: null,
    allowed_actions: allowedActions(conv, p, v),
    allowed_next: p.manage ? allowedNext(conv) : [],
  }
}

function senderView(m: any, v: Viewer, bizName?: string | null) {
  if (m.sender_party === "sedra" && v.party !== "sedra") return { party: "sedra", type: "sedra", id: null, display_name: SEDRA_SUPPORT_NAME, specialist: null, ai: false, avatar: { media_id: null } }
  if (m.sender_type === "system") return { party: "system", type: "system", id: null, display_name: null, specialist: null, ai: false, avatar: { media_id: null } }
  // Customers see the business, never staff names or user ids; Maryam's messages are labelled as AI (disclosure).
  if (v.party === "customer" && m.sender_party === "business") return { party: "business", type: "business", id: m.tenant_id, display_name: bizName ?? null, specialist: null, ai: m.origin === "ai", avatar: { media_id: null } }
  return { party: m.sender_party, type: m.sender_type, id: m.sender_id, display_name: m.sender_type === "specialist" ? null : m.sender_name ?? null, specialist: m.sender_type === "specialist" ? m.sender_id : null, ai: m.origin === "ai", avatar: { media_id: null } }
}

function attachmentLink(a: any, v: Viewer) {
  const base = v.party === "sedra" ? "/sedra/app/admin/helpdesk/attachments" : v.party === "customer" ? "/sedra/customer/helpdesk/attachments" : "/sedra/app/helpdesk/attachments"
  const q = v.party === "business" ? `?tenant_id=${encodeURIComponent(v.tenantId!)}` : ""
  return { id: a.id, filename: a.filename, content_type: a.content_type, size: a.size, preview_url: null, download_url: `${base}/${a.id}${q}` }
}

async function messagesView(c: C, v: Viewer, rows: any[]) {
  const ids = rows.flatMap((m) => (m.deleted ? [] : (m.attachment_ids ?? []) as string[]))
  const atts = ids.length ? await svc(c).listHelpdeskAttachments({ id: ids }, { take: ids.length, select: ["id", "filename", "content_type", "size"] }) : []
  const byId = new Map(atts.map((a: any) => [a.id, a]))
  const bizNames = new Map<string, string | null>()
  if (v.party === "customer") for (const m of rows) if (!bizNames.has(m.tenant_id)) bizNames.set(m.tenant_id, await businessName(c, m.tenant_id))
  const p = permsOf(v)
  return rows.map((m) => ({
    id: m.id, conversation_id: m.conversation_id, sender: senderView(m, v, bizNames.get(m.tenant_id)), origin: m.origin, visibility: m.visibility,
    allowed_actions: m.visibility === "draft" && !m.deleted && p.reply && v.party === "business" && !isMachine(v) ? ["send_draft", "discard_draft"] : [],
    text: m.deleted ? "" : m.text, created_at: m.created_at, edited_at: m.edited_at ?? null, deleted: !!m.deleted,
    attachments: m.deleted ? [] : ((m.attachment_ids ?? []) as string[]).map((id) => byId.get(id)).filter(Boolean).map((a) => attachmentLink(a, v)),
    delivery: "sent",
  }))
}

/* ------------------------------------------------------------------ unread */

async function unreadCounts(c: C, v: Viewer, convs: any[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!convs.length) return out
  const ids = convs.map((x) => x.id)
  const reads = await svc(c).listHelpdeskReadStates({ conversation_id: ids, user_id: v.actor.id }, { take: ids.length * 2 })
  const readAt = new Map<string, number>(reads.map((r: any) => [r.conversation_id, ms(r.read_at)]))
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  for (const conv of convs) {
    const vis = visibleTo(v.party, conv.kind)
    const since = new Date(readAt.get(conv.id) ?? 0)
    const { rows } = await pg.raw(
      `select count(*)::int as n from foulad_helpdesk_message
        where conversation_id = ? and deleted_at is null and deleted = false and created_at > ?
          and visibility in (${vis.map(() => "?").join(", ")}) and (sender_id is null or sender_id <> ?) and sender_party <> ?`,
      [conv.id, since, ...vis, v.actor.id, v.party]
    )
    out.set(conv.id, rows[0]?.n ?? 0)
  }
  return out
}

/* ------------------------------------------------------------------ list / get */

const PAGE_MAX = 100
const limitOf = (n: any, d: number) => Math.min(Math.max(Number.isFinite(Number(n)) ? Math.trunc(Number(n)) : d, 1), PAGE_MAX)
function cursorOf(s?: string | null): { at: string; id: string } | null {
  if (!s) return null
  try {
    const [at, id] = JSON.parse(Buffer.from(s, "base64url").toString("utf8"))
    if (typeof at !== "string" || typeof id !== "string" || Number.isNaN(Date.parse(at))) throw new Error("bad")
    return { at, id }
  } catch {
    throw new FouladError("invalid_input", "Invalid cursor", { reason: "invalid_cursor" })
  }
}
const makeCursor = (at: any, id: string) => Buffer.from(JSON.stringify([new Date(at).toISOString(), id])).toString("base64url")

export type ListFilters = { status?: string; assigned?: string; unread?: boolean; escalated?: boolean; kind?: string; tenant_id?: string; cursor?: string; limit?: number; updated_since?: string; tag?: string; ai_state?: string }

export async function listConversations(c: C, v: Viewer, f: ListFilters = {}) {
  need(permsOf(v), "view")
  const limit = limitOf(f.limit, 30)
  const where: string[] = ["deleted_at is null"]
  const b: any[] = []
  if (f.kind && !["business_sedra", "customer_business", "all"].includes(f.kind)) throw new FouladError("invalid_input", "Unknown kind", { reason: "invalid_kind" })
  if (v.party === "customer") {
    where.push("kind = 'customer_business'", "customer_id = ?"), b.push(v.customerId)
  } else if (v.party === "sedra") {
    // Sedra administration: its own conversations with businesses, and customer conversations while escalated.
    if (f.kind === "business_sedra") where.push("kind = 'business_sedra'")
    else if (f.kind === "customer_business") where.push("kind = 'customer_business' and escalated = true")
    else where.push("(kind = 'business_sedra' or (kind = 'customer_business' and escalated = true))")
  } else if (f.kind && f.kind !== "all") (where.push("kind = ?"), b.push(f.kind))
  else where.push("kind in ('business_sedra', 'customer_business')")
  const tenant = v.party === "business" ? v.tenantId : f.tenant_id ?? (v.party === "customer" ? v.tenantId : undefined)
  if (tenant) (where.push("tenant_id = ?"), b.push(tenant))
  // Sedra administration's queue never shows test businesses outside QA sessions (qa-visibility.ts).
  if (v.party === "sedra" && !(await seesTestBusinesses(c, v.actor))) {
    const hide = await testTenantIds(c)
    if (hide.length) (where.push(`tenant_id not in (${hide.map(() => "?").join(", ")})`), b.push(...hide))
  }
  const st = f.status ?? (v.party === "customer" ? "all" : "open")
  if (st === "open") where.push("status in ('open', 'pending')")
  else if (st === "closed") where.push("status in ('resolved', 'closed')")
  else if (st !== "all") {
    if (!STATUSES[st]) throw new FouladError("invalid_input", "Unknown status", { reason: "invalid_status" })
    where.push("status = ?"), b.push(st)
  }
  if (f.assigned && v.party !== "customer") {
    if (v.party === "sedra") {
      if (f.assigned === "me") (where.push("sedra_assignee_id = ?"), b.push(v.actor.id))
      else if (f.assigned === "unassigned") where.push("sedra_assignee_id is null")
      else (where.push("sedra_assignee_id = ?"), b.push(f.assigned))
    } else if (f.assigned === "me") (where.push("assignee_type = 'person' and assignee_id = ?"), b.push(v.actor.id))
    else if (f.assigned === "unassigned") where.push("assignee_type is null")
    else (where.push("assignee_id = ?"), b.push(f.assigned))
  }
  if (f.escalated) where.push("escalated = true")
  if (f.tag && v.party !== "customer") {
    if (!TAGS[f.tag]) throw new FouladError("invalid_input", "Unknown tag", { reason: "invalid_tag" })
    where.push("tags @> ?::jsonb"), b.push(JSON.stringify([f.tag]))
  }
  if (f.ai_state && v.party === "business") {
    if (!["active", "handoff_requested", "paused"].includes(f.ai_state)) throw new FouladError("invalid_input", "Unknown AI state", { reason: "invalid_ai_state" })
    where.push("ai_state = ?"), b.push(f.ai_state)
  }
  if (f.updated_since) {
    if (Number.isNaN(Date.parse(f.updated_since))) throw new FouladError("invalid_input", "updated_since must be an ISO time", { reason: "invalid_updated_since" })
    where.push("updated_at > ?"), b.push(new Date(f.updated_since))
  }
  const cur = cursorOf(f.cursor)
  if (cur) (where.push("(last_message_at, id) < (?::timestamptz, ?)"), b.push(cur.at, cur.id))
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const take = f.unread ? Math.min(limit * 5, 500) : limit + 1
  const { rows } = await pg.raw(`select id from foulad_helpdesk_conversation where ${where.join(" and ")} order by last_message_at desc, id desc limit ?`, [...b, take])
  const ids = rows.map((r: any) => r.id)
  const convs0 = ids.length ? await svc(c).listHelpdeskConversations({ id: ids }, { take: ids.length }) : []
  const byId = new Map(convs0.map((x: any) => [x.id, x]))
  let convs = ids.map((id: string) => byId.get(id)).filter(Boolean) as any[]
  convs = await Promise.all(convs.map((x) => autoClose(c, x)))
  const unread = await unreadCounts(c, v, convs)
  if (f.unread) convs = convs.filter((x) => (unread.get(x.id) ?? 0) > 0)
  const more = convs.length > limit
  const page = convs.slice(0, limit)
  const names = await personNames(c, page.flatMap((x) => [x.assignee_type === "person" ? x.assignee_id : null, v.party === "sedra" ? x.sedra_assignee_id : null]))
  const bizNames = new Map<string, string | null>()
  for (const x of page) if (!bizNames.has(x.tenant_id)) bizNames.set(x.tenant_id, await businessName(c, x.tenant_id))
  const views = await Promise.all(page.map((x) => conversationView(c, v, x, unread.get(x.id) ?? 0, names, bizNames.get(x.tenant_id) ?? null)))
  const last = page[page.length - 1]
  return {
    conversations: views,
    unread_count: [...unread.values()].reduce((s, n) => s + (n > 0 ? 1 : 0), 0),
    next_cursor: more && last ? makeCursor(last.last_message_at, last.id) : null,
  }
}

export async function getConversation(c: C, v: Viewer, id: string, o: { cursor?: string; limit?: number } = {}) {
  need(permsOf(v), "view")
  const conv = await loadConversation(c, v, id)
  const limit = limitOf(o.limit, 50)
  const vis = visibleTo(v.party, conv.kind)
  const cur = cursorOf(o.cursor)
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(
    `select id from foulad_helpdesk_message where conversation_id = ? and deleted_at is null and visibility in (${vis.map(() => "?").join(", ")})
       ${cur ? "and (created_at, id) < (?::timestamptz, ?)" : ""} order by created_at desc, id desc limit ?`,
    [conv.id, ...vis, ...(cur ? [cur.at, cur.id] : []), limit + 1]
  )
  const ids = rows.map((r: any) => r.id)
  const msgs0 = ids.length ? await svc(c).listHelpdeskMessages({ id: ids }, { take: ids.length }) : []
  const byId = new Map(msgs0.map((m: any) => [m.id, m]))
  const msgs = ids.map((i: string) => byId.get(i)).filter(Boolean) as any[]
  const more = msgs.length > limit
  const page = msgs.slice(0, limit)
  const unread = (await unreadCounts(c, v, [conv])).get(conv.id) ?? 0
  const last = page[page.length - 1]
  return {
    conversation: await conversationView(c, v, conv, unread),
    history: historyView(conv.history, v, conv, v.party === "customer" ? await businessName(c, conv.tenant_id) : null),
    messages: await messagesView(c, v, page),
    next_cursor: more && last ? makeCursor(last.created_at, last.id) : null,
  }
}

/** Entries a customer sees: status changes and Sedra joining or leaving, attributed to the business as a whole. */
const CUSTOMER_HISTORY = ["status", "escalation", "deescalation"]
function historyView(h: any, v: Viewer, conv?: any, bizName?: string | null) {
  if (v.party === "customer") {
    return (Array.isArray(h) ? h : []).filter((e: any) => CUSTOMER_HISTORY.includes(e.type)).map((e: any) => {
      const a = e.actor ?? {}
      const actor = a.type === "customer" ? { type: "customer", id: a.id ?? null, display_name: a.display_name ?? null }
        : a.side === "sedra" ? { type: "sedra", id: null, display_name: SEDRA_SUPPORT_NAME }
        : a.type === "system" || !a.type ? { type: "system", id: null, display_name: null }
        : { type: "business", id: conv?.tenant_id ?? null, display_name: bizName ?? null }
      return { type: e.type, at: e.at, ...(e.type === "status" ? { from: e.from ?? null, to: e.to ?? null } : {}), actor }
    })
  }
  return (Array.isArray(h) ? h : []).map((e: any) => ({
    ...e,
    actor: e.actor?.side === "sedra" && v.party !== "sedra" ? { type: "sedra", id: null, display_name: SEDRA_SUPPORT_NAME } : { type: e.actor?.type ?? "system", id: e.actor?.id ?? null, display_name: e.actor?.display_name ?? null },
  }))
}

/* ------------------------------------------------------------------ writes */

const cleanText = (t: unknown) => {
  const s = typeof t === "string" ? t.trim() : ""
  if (!s) throw new FouladError("invalid_input", "Write a message", { reason: "text_required" })
  if (s.length > TEXT_MAX) throw new FouladError("invalid_input", `A message has at most ${TEXT_MAX} characters`, { reason: "text_too_long", max: TEXT_MAX })
  return s
}

async function actorName(c: C, v: Viewer) {
  if (v.party === "customer") return (await customerName(c, v.customerId!)) ?? "Customer"
  return (await personNames(c, [v.actor.id])).get(v.actor.id) ?? (v.party === "sedra" ? "Sedra administrator" : "A team member")
}

function historyActor(v: Viewer, name: string) {
  if (v.party === "customer") return { type: "customer", id: v.customerId, display_name: name, side: "customer" }
  if (isMachine(v)) return { type: "assistant", id: v.actor.id, display_name: null, side: "business" }
  return { type: "person", id: v.actor.id, display_name: name, side: v.party }
}
/** Maryam (specialist "support") in history entries and as a message sender. */
export const MARYAM_ACTOR = { type: "specialist", id: "support", display_name: null, side: "business" }
const SYSTEM_ACTOR = { type: "system", id: null, display_name: null }

async function claimAttachments(c: C, v: Viewer, ids: string[] | undefined, conversationId: string) {
  const list = [...new Set(ids ?? [])]
  if (!list.length) return []
  if (list.length > ATTACHMENTS_PER_MESSAGE) throw new FouladError("unprocessable", `At most ${ATTACHMENTS_PER_MESSAGE} files per message`, { reason: "too_many" })
  const rows = await svc(c).listHelpdeskAttachments({ id: list }, { take: list.length, select: ["id", "uploaded_by", "uploader_party", "tenant_id", "conversation_id", "message_id", "created_at"] })
  for (const id of list) {
    const a = rows.find((r: any) => r.id === id)
    const mine = a && a.uploaded_by === v.actor.id && a.uploader_party === v.party && (v.party !== "business" || a.tenant_id === v.tenantId)
    if (!mine) throw new FouladError("unprocessable", "Unknown attachment", { reason: "not_found", attachment_id: id })
    if (a.message_id) throw new FouladError("unprocessable", "This attachment was already sent", { reason: "already_sent", attachment_id: id })
    if (Date.now() - ms(a.created_at) > ATTACHMENT_UNSENT_TTL_MS) throw new FouladError("unprocessable", "This upload expired; upload the file again", { reason: "expired", attachment_id: id })
  }
  return list
}

type Origin = "human" | "ai" | "system"
/**
 * Writes one message and updates the conversation. origin "ai": Maryam or an AI assistant (sender: specialist
 * "support" of the business); origin "system": joins and notices. Human messages carry the person or customer.
 */
export async function writeMessage(c: C, v: Viewer, conv: any, i: { text: string; visibility: string; attachment_ids?: string[]; idempotency_key?: string | null; origin?: Origin; extraPatch?: Record<string, any> }) {
  const origin: Origin = i.origin ?? (isMachine(v) ? "ai" : "human")
  const name = origin === "human" ? await actorName(c, v) : null
  const att = origin === "human" ? await claimAttachments(c, v, i.attachment_ids, conv.id) : []
  const sender =
    origin === "system" ? { sender_party: "system", sender_type: "system", sender_id: null, sender_name: null }
    : origin === "ai" ? { sender_party: "business", sender_type: "specialist", sender_id: "support", sender_name: null }
    : v.party === "customer" ? { sender_party: "customer", sender_type: "customer", sender_id: v.customerId, sender_name: name }
    : { sender_party: v.party, sender_type: "person", sender_id: v.actor.id, sender_name: name }
  const msg = await svc(c).createHelpdeskMessages({
    conversation_id: conv.id, tenant_id: conv.tenant_id, ...sender,
    origin, visibility: i.visibility, text: i.text, attachment_ids: att.length ? att : null, idempotency_key: i.idempotency_key ?? null,
  })
  if (att.length) for (const id of att) await svc(c).updateHelpdeskAttachments({ id, conversation_id: conv.id, message_id: msg.id })
  const at = now()
  const patch: Record<string, any> = { id: conv.id, last_message_at: at, message_count: (conv.message_count ?? 0) + 1, ...(i.extraPatch ?? {}) }
  let history = patch.history ?? conv.history
  if (i.visibility === "public") Object.assign(patch, { last_public_preview: i.text.slice(0, PREVIEW_CHARS), last_public_at: at })
  if (i.visibility === "public" && conv.kind === "customer_business") {
    // ai_auto_replies is reset only by a person of the business: a customer answering Maryam's automatic reply goes to a person.
    if (sender.sender_party === "customer") Object.assign(patch, { last_customer_message_at: at })
    if (sender.sender_party === "business") Object.assign(patch, { last_business_reply_at: at, ...(origin === "human" ? { ai_auto_replies: 0 } : {}) })
  }
  // Q2.3: a new message from the customer (customer_business) or the business (business_sedra) reopens a pending or
  // resolved conversation.
  const reopens = conv.kind === "customer_business" ? sender.sender_party === "customer" : sender.sender_party === "business"
  if (i.visibility === "public" && reopens && origin !== "system" && (conv.status === "pending" || conv.status === "resolved")) {
    history = pushHistory(history, { type: "status", from: conv.status, to: "open", at: at.toISOString(), actor: SYSTEM_ACTOR, reason: "new_message" })
    Object.assign(patch, { status: "open", status_changed_at: at })
  }
  if (history !== conv.history) patch.history = history
  const updated = await svc(c).updateHelpdeskConversations(patch)
  if (origin === "human") await markRead(c, v, conv.id, true)
  return { msg, conv: updated, name }
}

export type CreateInput = { tenant_id?: string; subject: string; category: string; priority?: string; text: string; attachment_ids?: string[]; idempotency_key?: string | null; previous_conversation_id?: string; kind?: "business_sedra" | "customer_business"; order_id?: string }

/**
 * Starts a conversation. business_sedra: a business member or Sedra administration. customer_business: a customer
 * (in a store, or about one of their orders), or a business member about an order of this business (the customer is
 * the order's customer).
 */
export async function createConversation(c: C, v: Viewer, i: CreateInput) {
  need(permsOf(v), "reply")
  const kind = v.party === "customer" ? "customer_business" : i.kind ?? "business_sedra"
  if (kind === "customer_business" && v.party === "sedra") throw new FouladError("forbidden", "Sedra administration joins customer conversations through escalation", { reason: "not_a_party" })
  let tenantId = v.party === "business" ? v.tenantId! : v.party === "customer" ? v.tenantId ?? null : i.tenant_id
  let customerId: string | null = v.party === "customer" ? v.customerId! : null
  let orderLink: string | null = null
  if (kind === "customer_business" && i.order_id) {
    if (v.party === "customer") {
      const o = await getOrder(c, v.customerId!, i.order_id, v.tenantId ?? null)
      tenantId = o.merchant?.tenant_id ?? null
    } else {
      const o: any = await TenantScope.assertOrder(c, tenantId!, i.order_id)
      if (!o?.customer_id) throw new FouladError("unprocessable", "This order has no customer account to write to", { reason: "no_customer" })
      customerId = o.customer_id
    }
    orderLink = i.order_id
  }
  if (kind === "customer_business" && v.party === "business" && !customerId) throw new FouladError("invalid_input", "Name the order this conversation is about", { reason: "order_required" })
  if (!tenantId) throw new FouladError("invalid_input", "tenant_id is required", { reason: "business_context_required" })
  if (v.party !== "business" && !(await businessName(c, tenantId))) throw new FouladError("not_found", "Business not found")
  const subject = typeof i.subject === "string" ? i.subject.trim() : ""
  if (subject.length < 3 || subject.length > 140) throw new FouladError("invalid_input", "The subject has 3 to 140 characters", { reason: "invalid_subject" })
  if (!CATEGORIES[kind][i.category]) throw new FouladError("invalid_input", "Unknown category", { reason: "invalid_category", allowed: Object.keys(CATEGORIES[kind]) })
  if (v.party === "customer" && i.priority && i.priority !== "normal") throw new FouladError("invalid_input", "Customers cannot set a priority", { reason: "invalid_priority" })
  const priority = i.priority ?? "normal"
  if (!PRIORITIES[priority]) throw new FouladError("invalid_input", "Unknown priority", { reason: "invalid_priority" })
  if (v.party === "business" && priority !== "normal" && !permsOf(v).manage) need(permsOf(v), "manage")
  const text = cleanText(i.text)
  if (i.idempotency_key) {
    const [dup] = await svc(c).listHelpdeskConversations({ created_by_id: v.actor.id, idempotency_key: i.idempotency_key }, { take: 1 })
    if (dup) {
      if (dup.tenant_id !== tenantId || dup.kind !== kind || dup.subject !== subject || dup.category !== i.category) throw idemConflict()
      return { ...(await getConversation(c, v, dup.id, { limit: 20 })), already: true }
    }
  }
  await rateCheck(c, v, "conversation")
  const name = await actorName(c, v)
  const at = now()
  const aiMode = kind === "customer_business" ? helpdeskSettings(await tenantRow(c, tenantId)).ai : "off"
  const links: Record<string, string> = {}
  if (i.previous_conversation_id) links.previous_conversation_id = i.previous_conversation_id
  if (orderLink) links.order_id = orderLink
  const conv = await svc(c).createHelpdeskConversations({
    kind, tenant_id: tenantId, customer_id: customerId, subject, status: "open", category: i.category, priority, escalated: false,
    assignee_type: null, assignee_id: null, sedra_assignee_id: v.party === "sedra" ? v.actor.id : null,
    links: Object.keys(links).length ? links : null,
    history: [{ type: "status", from: null, to: "open", at: at.toISOString(), actor: historyActor(v, name), reason: null }],
    created_by_type: v.party === "sedra" ? "sedra" : v.party === "customer" ? "customer" : "user", created_by_id: v.actor.id, last_message_at: at, message_count: 0, status_changed_at: at,
    idempotency_key: i.idempotency_key ?? null, tags: [], ai_state: aiMode === "off" ? null : "active", ai_auto_replies: 0,
  })
  const w = await writeMessage(c, v, conv, { text, visibility: "public", attachment_ids: i.attachment_ids })
  await notifyOtherParty(c, v, w.conv, "conversation.new", subject)
  afterWrite(c, w.conv, w.msg)
  return { ...(await getConversation(c, v, conv.id, { limit: 20 })), already: false }
}

export async function sendMessage(c: C, v: Viewer, id: string, i: { text: string; visibility?: string; attachment_ids?: string[]; idempotency_key?: string | null }) {
  const p = permsOf(v)
  if (isMachine(v)) { if (!p.draft) need(p, "reply") } else need(p, "reply")
  const conv = await loadConversation(c, v, id)
  // An AI assistant writes a draft that a person sends (Q13.1); it never sends to anyone.
  const visibility = isMachine(v) ? "draft" : i.visibility ?? "public"
  const allowedVis = v.party === "sedra" ? ["public", "sedra_internal"] : v.party === "customer" ? ["public"] : isMachine(v) ? ["draft"] : ["public", "internal"]
  if (!allowedVis.includes(visibility)) throw new FouladError("invalid_input", "Unknown visibility", { reason: "invalid_visibility", allowed: allowedVis })
  if (conv.status === "closed") throw new FouladError("conflict", "This conversation is closed. Reopen it or start a new one.", { reason: "conversation_closed" })
  const text = cleanText(i.text)
  if (i.idempotency_key) {
    const [dup] = await svc(c).listHelpdeskMessages({ conversation_id: conv.id, sender_id: v.actor.id, idempotency_key: i.idempotency_key }, { take: 1 })
    if (dup) {
      if (dup.text !== text || dup.visibility !== visibility) throw idemConflict()
      return { message: (await messagesView(c, v, [dup]))[0], already: true }
    }
  }
  await rateCheck(c, v, "message")
  if (isMachine(v) && i.attachment_ids?.length) throw new FouladError("invalid_input", "Drafts from assistants carry no attachments", { reason: "invalid_input" })
  const w = await writeMessage(c, v, conv, { text, visibility, attachment_ids: i.attachment_ids, idempotency_key: i.idempotency_key })
  if (visibility === "public") await notifyOtherParty(c, v, w.conv, "conversation.message", conv.subject)
  afterWrite(c, w.conv, w.msg)
  return { message: (await messagesView(c, v, [w.msg]))[0], already: false }
}

export async function updateConversation(c: C, v: Viewer, id: string, i: { status?: string; priority?: string; category?: string; tags?: string[]; assignee?: { type: "person" | "specialist"; id: string } | null | "me"; reason?: string; if_updated_at?: string }) {
  const p = permsOf(v)
  if (v.party === "customer" || isMachine(v)) throw new FouladError("forbidden", "Only the business and Sedra support change a conversation", { reason: "missing_permission", permission: "support.manage" })
  const conv = await loadConversation(c, v, id)
  if (i.if_updated_at && ms(i.if_updated_at) !== ms(conv.updated_at)) {
    throw new FouladError("conflict", "This conversation changed. Refresh and try again.", { reason: "stale_state", updated_at: conv.updated_at })
  }
  const name = await actorName(c, v)
  const at = now()
  const actor = historyActor(v, name)
  let history = conv.history
  const patch: Record<string, any> = { id: conv.id }
  let changed = false
  let statusChanged: string | null = null
  if (i.status !== undefined && i.status !== conv.status) {
    need(p, "manage")
    const next = allowedNext(conv)
    if (!STATUSES[i.status] || !next.includes(i.status)) throw new FouladError("conflict", `Cannot move from ${conv.status} to ${i.status}`, { reason: "invalid_transition", current_status: conv.status, allowed_next: next })
    Object.assign(patch, { status: i.status, status_changed_at: at })
    history = pushHistory(history, { type: "status", from: conv.status, to: i.status, at: at.toISOString(), actor, reason: i.reason ?? null })
    statusChanged = i.status
    changed = true
  }
  if (i.priority !== undefined && i.priority !== conv.priority) {
    need(p, "manage")
    if (!PRIORITIES[i.priority]) throw new FouladError("invalid_input", "Unknown priority", { reason: "invalid_priority" })
    patch.priority = i.priority
    history = pushHistory(history, { type: "priority", from: conv.priority, to: i.priority, at: at.toISOString(), actor, reason: null })
    changed = true
  }
  if (i.category !== undefined && i.category !== conv.category) {
    need(p, "manage")
    if (!(CATEGORIES as any)[conv.kind]?.[i.category]) throw new FouladError("invalid_input", "Unknown category", { reason: "invalid_category" })
    patch.category = i.category
    history = pushHistory(history, { type: "category", from: conv.category, to: i.category, at: at.toISOString(), actor, reason: null })
    changed = true
  }
  if (i.tags !== undefined) {
    need(p, "manage")
    const tags = normalTags(i.tags)
    const before = Array.isArray(conv.tags) ? conv.tags : []
    if (JSON.stringify([...tags].sort()) !== JSON.stringify([...before].sort())) {
      patch.tags = tags
      history = pushHistory(history, { type: "tags", from: before, to: tags, at: at.toISOString(), actor, reason: null })
      changed = true
    }
  }
  let assignedTo: string | null = null
  if (i.assignee !== undefined) {
    if (v.party === "sedra") {
      const to = i.assignee === "me" ? v.actor.id : i.assignee === null ? null : i.assignee.type === "person" ? i.assignee.id : null
      if (to !== conv.sedra_assignee_id) {
        if (to && to !== v.actor.id) {
          const admins = await c.resolve(TENANT_MODULE).listPlatformAdmins({ user_id: to }, { take: 1 })
          if (!admins.length) throw new FouladError("invalid_input", "Assign to a Sedra administrator", { reason: "invalid_assignee" })
        }
        patch.sedra_assignee_id = to
        history = pushHistory(history, { type: "assignment", from: conv.sedra_assignee_id ? { type: "person", id: conv.sedra_assignee_id, side: "sedra" } : null, to: to ? { type: "person", id: to, side: "sedra" } : null, at: at.toISOString(), actor, reason: null, side: "sedra" })
        changed = true
      }
    } else {
      const take = i.assignee === "me" || (i.assignee && i.assignee.type === "person" && i.assignee.id === v.actor.id)
      if (take) need(p, "reply")
      else need(p, "manage")
      const to = i.assignee === "me" ? { type: "person", id: v.actor.id } : i.assignee
      if (to && to.type === "person" && to.id !== v.actor.id) {
        const members = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: conv.tenant_id, actor_type: "user", actor_id: to.id }, { take: 1 })
        if (!members.length || members[0].vendor_id) throw new FouladError("invalid_input", "Assign to a member of this business", { reason: "invalid_assignee" })
      }
      if (to && to.type === "specialist" && !["manager", "sales", "marketing", "finance", "inventory", "support"].includes(to.id)) throw new FouladError("invalid_input", "Unknown specialist", { reason: "invalid_assignee" })
      const same = (to?.type ?? null) === (conv.assignee_type ?? null) && (to?.id ?? null) === (conv.assignee_id ?? null)
      if (!same) {
        Object.assign(patch, { assignee_type: to?.type ?? null, assignee_id: to?.id ?? null })
        history = pushHistory(history, { type: "assignment", from: conv.assignee_type ? { type: conv.assignee_type, id: conv.assignee_id } : null, to: to ? { type: to.type, id: to.id } : null, at: at.toISOString(), actor, reason: null })
        changed = true
        if (to?.type === "person" && to.id !== v.actor.id) assignedTo = to.id
      }
    }
  }
  if (!changed) return { ...(await getConversation(c, v, conv.id, { limit: 1 })), already: true }
  patch.history = history
  const updated = await svc(c).updateHelpdeskConversations(patch)
  if (statusChanged) await notifyOtherParty(c, v, updated, "conversation.status_changed", conv.subject)
  if (assignedTo) await notifyBusiness(c, updated, [assignedTo], "conversation.assigned")
  return { ...(await getConversation(c, v, conv.id, { limit: 1 })), already: false }
}

export async function editMessage(c: C, v: Viewer, messageId: string, i: { text?: string; delete?: boolean }) {
  need(permsOf(v), "reply")
  const [m] = await svc(c).listHelpdeskMessages({ id: messageId }, { take: 1 })
  if (!m) throw new FouladError("not_found", "Message not found")
  await loadConversation(c, v, m.conversation_id)
  if (m.sender_id !== v.actor.id || m.sender_party !== v.party || m.origin !== "human") throw new FouladError("forbidden", "You can change only your own messages", { reason: "not_your_message" })
  if (m.deleted) return { message: (await messagesView(c, v, [m]))[0], already: true }
  if (Date.now() - ms(m.created_at) > EDIT_WINDOW_MS) throw new FouladError("conflict", "Messages can be changed for 15 minutes after sending", { reason: "edit_window_closed" })
  let row
  if (i.delete) {
    row = await svc(c).updateHelpdeskMessages({ id: m.id, deleted: true, original_text: m.original_text ?? m.text, text: "" })
    if (m.attachment_ids?.length) await svc(c).deleteHelpdeskAttachments(m.attachment_ids)
  } else {
    const text = cleanText(i.text)
    row = await svc(c).updateHelpdeskMessages({ id: m.id, text, edited_at: now(), original_text: m.original_text ?? m.text })
  }
  return { message: (await messagesView(c, v, [row]))[0], already: false }
}

export async function markRead(c: C, v: Viewer, id: string, skipLoad = false) {
  if (!skipLoad) {
    need(permsOf(v), "view")
    await loadConversation(c, v, id)
  }
  const s = svc(c)
  const [r] = await s.listHelpdeskReadStates({ conversation_id: id, user_id: v.actor.id }, { take: 1 })
  if (r) await s.updateHelpdeskReadStates({ id: r.id, read_at: now() })
  else await s.createHelpdeskReadStates({ conversation_id: id, user_id: v.actor.id, read_at: now() })
  // Q8.3: opening a conversation also clears its inbox notifications for this person.
  try {
    const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    await pg.raw(`update foulad_app_notification set read_at = coalesce(read_at, now()), requires_action = false, action_resolved_at = case when requires_action then now() else action_resolved_at end where user_id = ? and (read_at is null or requires_action) and deleted_at is null and data->>'conversation_id' = ?`, [v.actor.id, id])
  } catch { /* inbox rows are best effort */ }
  return { conversation_id: id, read: true }
}

/* ------------------------------------------------------------------ attachments */

const SNIFF: [string, (b: Buffer) => boolean][] = [
  ["image/png", (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ["image/jpeg", (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["image/webp", (b) => b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP"],
  ["image/heic", (b) => b.length > 12 && b.subarray(4, 8).toString("latin1") === "ftyp" && /^(heic|heix|hevc|mif1|msf1)$/.test(b.subarray(8, 12).toString("latin1"))],
  ["application/pdf", (b) => b.length > 5 && b.subarray(0, 5).toString("latin1") === "%PDF-"],
]

export async function uploadAttachment(c: C, v: Viewer, i: { filename?: string; content_type?: string; data_base64?: string }) {
  need(permsOf(v), "reply")
  if (isMachine(v)) throw new FouladError("forbidden", "Assistants do not upload files", { reason: "missing_permission", permission: "support.reply" })
  if (typeof i.data_base64 !== "string" || !i.data_base64) throw new FouladError("unprocessable", "Choose a file", { reason: "type_not_allowed" })
  if (i.data_base64.length > Math.ceil((ATTACHMENT_MAX_BYTES * 4) / 3) + 8) throw new FouladError("unprocessable", "A file has at most 10 MB", { reason: "too_large" })
  const buf = Buffer.from(i.data_base64, "base64")
  if (!buf.length) throw new FouladError("unprocessable", "Choose a file", { reason: "type_not_allowed" })
  if (buf.length > ATTACHMENT_MAX_BYTES) throw new FouladError("unprocessable", "A file has at most 10 MB", { reason: "too_large" })
  const kind = SNIFF.find(([, ok]) => ok(buf))?.[0]
  if (!kind) throw new FouladError("unprocessable", "Send a photo (JPEG, PNG, WebP, HEIC) or a PDF", { reason: "type_not_allowed" })
  if (kind === "application/pdf") {
    const s = buf.toString("latin1")
    if (/\/(JavaScript|JS|EmbeddedFile|Launch|OpenAction|AA|RichMedia|XFA)\b/.test(s)) throw new FouladError("unprocessable", "This PDF contains scripts or embedded files and cannot be sent", { reason: "unsafe_content" })
  }
  await rateCheck(c, v, "upload")
  const filename = (typeof i.filename === "string" && i.filename.trim() ? i.filename.trim() : "file").replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 120)
  const row = await svc(c).createHelpdeskAttachments({
    tenant_id: v.party === "sedra" ? null : v.tenantId ?? null, uploader_party: v.party, uploaded_by: v.actor.id, filename, content_type: kind, size: buf.length,
    sha256: crypto.createHash("sha256").update(buf).digest("hex"), data_base64: buf.toString("base64"),
  })
  return { attachment: { id: row.id, filename: row.filename, content_type: row.content_type, size: row.size } }
}

/** The file, for a party of its conversation (or its uploader before it is sent). */
export async function downloadAttachment(c: C, v: Viewer, id: string) {
  need(permsOf(v), "view")
  const [a] = await svc(c).listHelpdeskAttachments({ id }, { take: 1 })
  if (!a) throw new FouladError("not_found", "File not found")
  if (!a.conversation_id) {
    if (a.uploaded_by !== v.actor.id || a.uploader_party !== v.party) throw new FouladError("not_found", "File not found")
  } else {
    const conv = await loadConversation(c, v, a.conversation_id)
    if (a.message_id) {
      const [m] = await svc(c).listHelpdeskMessages({ id: a.message_id }, { take: 1 })
      if (!m || m.deleted || !visibleTo(v.party, conv.kind).includes(m.visibility)) throw new FouladError("not_found", "File not found")
    }
  }
  return { content_type: a.content_type, filename: a.filename, body: Buffer.from(a.data_base64, "base64") }
}

/* ------------------------------------------------------------------ rate limits (Q14.2) */

const LIMITS = { message: { n: 30, windowMs: 60_000 }, upload: { n: 20, windowMs: 3600_000 }, conversation: { n: 10, windowMs: 3600_000 } } as const
async function rateCheck(c: C, v: Viewer, what: keyof typeof LIMITS) {
  const { n, windowMs } = LIMITS[what]
  const since = new Date(Date.now() - windowMs)
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const table = what === "message" ? "foulad_helpdesk_message" : what === "upload" ? "foulad_helpdesk_attachment" : "foulad_helpdesk_conversation"
  const col = what === "message" ? "sender_id" : what === "upload" ? "uploaded_by" : "created_by_id"
  const { rows } = await pg.raw(`select count(*)::int as n from ${table} where ${col} = ? and created_at > ?`, [v.actor.id, since])
  if ((rows[0]?.n ?? 0) >= n) throw new FouladError("rate_limited", "Too many requests. Try again shortly.", { retry_after: Math.ceil(windowMs / 1000), per: "person" })
}

/* ------------------------------------------------------------------ notifications (Q12) */

const KIND_TEXT: Record<string, { business: string; customer?: string; sedra: string; requires_action: boolean; severity: "info" | "warning" }> = {
  "conversation.new": { business: "New message from Sedra support", customer: "New message from a customer", sedra: "New support conversation", requires_action: true, severity: "info" },
  "conversation.message": { business: "New message from Sedra support", customer: "New message from a customer", sedra: "New message in a support conversation", requires_action: false, severity: "info" },
  "conversation.status_changed": { business: "Support conversation updated", sedra: "Support conversation updated", requires_action: false, severity: "info" },
  "conversation.assigned": { business: "A support conversation was assigned to you", sedra: "A support conversation was assigned to you", requires_action: false, severity: "info" },
  "conversation.escalated": { business: "A customer conversation was escalated to Sedra support", sedra: "A customer conversation was escalated", requires_action: true, severity: "warning" },
  "conversation.handoff": { business: "Maryam needs a person for a customer conversation", sedra: "", requires_action: true, severity: "info" },
}

/** Recipients on the business side: members holding support.view (owners and managers by default, operators too). */
async function businessRecipients(c: C, tenantId: string, exclude?: string) {
  const tenants = c.resolve(TENANT_MODULE)
  const [t] = await tenants.listTenants({ id: tenantId }, { take: 1 })
  if (!t) return []
  const members = await tenants.listTenantMembers({ tenant_id: tenantId, actor_type: "user" }, { take: 500 })
  return members
    .filter((m: any) => !m.vendor_id && m.actor_id !== exclude)
    .filter((m: any) => hasPermission({ type: "user", id: m.actor_id, scopes: "*", platformAdmin: false, memberships: { [tenantId]: m.role } } as Actor, t, "support.view"))
    .map((m: any) => m.actor_id as string)
}

async function notifyBusiness(c: C, conv: any, userIds: string[], kind: string, from?: Party) {
  const k = KIND_TEXT[kind]
  if (!userIds.length) return
  try {
    await notifyUsers(c, userIds, {
      title: from === "customer" && k.customer ? k.customer : k.business, body: conv.subject.slice(0, 80),
      data: { type: "conversation", kind, tenant_id: conv.tenant_id, conversation_id: conv.id, thread: conv.id, specialist: "support", conversation_kind: conv.kind },
      severity: k.severity, requires_action: k.requires_action,
    })
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] helpdesk notification failed: ${e?.message ?? e}`) } catch { /* no logger */ }
  }
}

async function notifyOtherParty(c: C, v: Viewer, conv: any, kind: string, subject: string) {
  if (conv.kind === "customer_business") {
    // Business recipients for customer and Sedra messages; the customer by email for business and Sedra replies;
    // Sedra administration while the conversation is escalated.
    if (v.party !== "business") await notifyBusiness(c, conv, await businessRecipients(c, conv.tenant_id), kind, v.party)
    if (v.party !== "customer" && kind === "conversation.message") await notifyCustomer(c, conv)
    if (conv.escalated && v.party !== "sedra") await notifySedra(c, conv, kind, subject)
    return
  }
  if (v.party === "sedra") return notifyBusiness(c, conv, await businessRecipients(c, conv.tenant_id), kind)
  return notifySedra(c, conv, kind, subject)
}

async function notifySedra(c: C, conv: any, kind: string, subject: string) {
  const k = KIND_TEXT[kind]
  try {
    const admins = await c.resolve(TENANT_MODULE).listPlatformAdmins({}, { take: 200 })
    const ids = conv.sedra_assignee_id ? [conv.sedra_assignee_id] : admins.map((a: any) => a.user_id)
    await notifyUsers(c, ids, {
      title: k.sedra, body: subject.slice(0, 80),
      data: { type: "helpdesk_admin", kind, tenant_id: conv.tenant_id, conversation_id: conv.id, thread: conv.id, conversation_kind: conv.kind },
      severity: k.severity, requires_action: kind === "conversation.new" || kind === "conversation.escalated",
    })
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] helpdesk admin notification failed: ${e?.message ?? e}`) } catch { /* no logger */ }
  }
}

/* ------------------------------------------------------------------ viewers */

export async function businessViewer(c: C, actor: Actor, tenantId: string): Promise<Viewer> {
  const [t] = await c.resolve(TENANT_MODULE).listTenants({ id: tenantId }, { take: 1 })
  if (!t) throw new FouladError("not_found", "Business not found")
  return { party: "business", actor, tenantId: t.id, tenant: t }
}
export const sedraViewer = (actor: Actor): Viewer => {
  if (actor.context !== "platform" || !actor.platformAdmin) throw new FouladError("forbidden", "Platform administrators only")
  return { party: "sedra", actor }
}


const idemConflict = () => new FouladError("idempotency_conflict", "idempotency_key was already used with a different request")

/**
 * Idempotency for Helpdesk writes that do not run through the capability pipeline (Sedra administration routes and
 * attachment uploads). Same store and rule as the pipeline (foulad_idempotency_record, per actor and key): the same
 * key with the same request returns the first result with `already: true`; the same key with a different request
 * (operation, target or body) is 409 `idempotency_conflict`. Without a key the write simply runs.
 */
export async function idempotent<T>(c: C, actor: Actor, key: string | null | undefined, op: string, request: unknown, fn: () => Promise<T>): Promise<T> {
  if (!key) return fn()
  const k = `helpdesk-${String(key).slice(0, 100)}`
  const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
  const actorId = `${actor.type}:${actor.id}`
  const hash = stableHash({ op, r: request })
  const [prev] = await gov.listIdempotencyRecords({ actor_id: actorId, key: k }, { take: 1 })
  if (prev) {
    if (prev.request_hash !== hash) throw idemConflict()
    return { ...(prev.response as any), already: true }
  }
  const out: any = await fn()
  try {
    await gov.createIdempotencyRecords({ actor_id: actorId, key: k, capability: `helpdesk.${op}`, request_hash: hash, response: out })
  } catch {
    // A concurrent request with the same key stored its record first; the row-level duplicate checks still hold.
  }
  return out
}

/** The Idempotency-Key header, else body.idempotency_key. */
export function helpdeskKey(req: any, body: any): string | null {
  const h = req.headers?.["idempotency-key"]
  if (typeof h === "string" && h) return h.slice(0, 100)
  return typeof body?.idempotency_key === "string" && body.idempotency_key ? body.idempotency_key.slice(0, 100) : null
}

/* ------------------------------------------------------------------ H2: tags, settings, viewers */

/** Core's fixed tag vocabulary (people and Maryam pick from it; no free text, so tags are safe to show and filter). */
export const TAGS: Record<string, L> = {
  where_is_my_order: { en: "Where is my order", ar: "أين طلبي" }, late_delivery: { en: "Late delivery", ar: "تأخر التوصيل" },
  damaged_item: { en: "Damaged item", ar: "منتج تالف" }, wrong_item: { en: "Wrong item", ar: "منتج خاطئ" },
  refund_request: { en: "Refund request", ar: "طلب استرداد" }, cancel_request: { en: "Cancellation", ar: "إلغاء" },
  return_request: { en: "Return", ar: "إرجاع" }, payment_issue: { en: "Payment issue", ar: "مشكلة في الدفع" },
  product_question: { en: "Product question", ar: "سؤال عن منتج" }, availability: { en: "Availability", ar: "التوفر" },
  address_change: { en: "Address change", ar: "تغيير العنوان" }, invoice_request: { en: "Invoice request", ar: "طلب فاتورة" },
  booking_change: { en: "Booking change", ar: "تغيير الحجز" }, complaint: { en: "Complaint", ar: "شكوى" },
  wants_person: { en: "Asked for a person", ar: "طلب التحدث مع شخص" }, account_access: { en: "Account access", ar: "الدخول إلى الحساب" },
  website_issue: { en: "Website issue", ar: "مشكلة في الموقع" }, billing_question: { en: "Billing question", ar: "سؤال عن الفوترة" },
  urgent: { en: "Urgent", ar: "عاجل" }, positive_feedback: { en: "Positive feedback", ar: "ملاحظة إيجابية" },
}
export const TAGS_MAX = 8
export function normalTags(t: unknown): string[] {
  if (!Array.isArray(t)) throw new FouladError("invalid_input", "tags is a list", { reason: "invalid_tag" })
  const out = [...new Set(t.map((x) => String(x)))]
  for (const x of out) if (!TAGS[x]) throw new FouladError("invalid_input", `Unknown tag "${x.slice(0, 40)}"`, { reason: "invalid_tag", allowed: Object.keys(TAGS) })
  if (out.length > TAGS_MAX) throw new FouladError("invalid_input", `At most ${TAGS_MAX} tags`, { reason: "too_many_tags" })
  return out
}

export function triageView(t: any) {
  return {
    category: t.category ?? null, priority: t.priority ?? null, tags: Array.isArray(t.tags) ? t.tags : [], intent: t.intent ?? null,
    sensitive: !!t.sensitive, needs_person: !!t.needs_person, confidence: typeof t.confidence === "number" ? t.confidence : null,
    source: t.source ?? null, at: t.at ?? null, handoff_reason: t.handoff_reason ?? null, ai_unavailable: t.ai_unavailable ?? null,
  }
}

export async function tenantRow(c: C, tenantId: string) {
  const [t] = await c.resolve(TENANT_MODULE).listTenants({ id: tenantId }, { take: 1 })
  if (!t) throw new FouladError("not_found", "Business not found")
  return t
}

/**
 * Per-business Helpdesk AI setting (Q11.1, H2): `off` (the default; owner decision 2026-12-08), `draft` (Maryam
 * classifies and drafts; a person sends) or `auto` (Maryam also answers simple questions in the listed categories
 * herself, and hands off everything else). AI triage and drafting spend the business's AI credits, so `draft` and
 * `auto` are an explicit opt-in by the business owner; turning AI off is open to anyone with `support.manage`. With AI
 * off, conversations are still classified by rules (no credits). Money categories (payment, return) are never
 * answered automatically.
 */
export type AiMode = "off" | "draft" | "auto"
export const AUTO_RESOLVABLE = ["order", "delivery", "product", "booking", "other"]
export function helpdeskSettings(t: any): { ai: AiMode; auto_resolve_categories: string[] } {
  const h = t?.settings?.helpdesk ?? {}
  const ai: AiMode = ["off", "draft", "auto"].includes(h.ai) ? h.ai : "off"
  const cats = Array.isArray(h.auto_resolve_categories) ? h.auto_resolve_categories.filter((x: string) => AUTO_RESOLVABLE.includes(x)) : []
  return { ai, auto_resolve_categories: cats }
}

export async function getHelpdeskSettings(c: C, v: Viewer) {
  need(permsOf(v), "view")
  const s = helpdeskSettings(await tenantRow(c, v.tenantId!))
  return { ...s, auto_resolvable_categories: AUTO_RESOLVABLE, allowed_actions: permsOf(v).manage ? ["turn_ai_off", ...(isOwner(v) ? ["enable_draft", "enable_auto"] : [])] : [] }
}
const isOwner = (v: Viewer) => v.party === "business" && v.actor.type === "user" && v.actor.memberships?.[v.tenantId!] === "owner"

export async function setHelpdeskSettings(c: C, v: Viewer, i: { ai?: AiMode; auto_resolve_categories?: string[] }) {
  need(permsOf(v), "manage")
  const cur = helpdeskSettings(await tenantRow(c, v.tenantId!))
  const ai = i.ai ?? cur.ai
  if (!["off", "draft", "auto"].includes(ai)) throw new FouladError("invalid_input", "ai is off, draft or auto", { reason: "invalid_ai_mode" })
  const cats = i.auto_resolve_categories ?? cur.auto_resolve_categories
  for (const x of cats) if (!AUTO_RESOLVABLE.includes(x)) throw new FouladError("invalid_input", `"${String(x).slice(0, 40)}" cannot be answered automatically`, { reason: "invalid_category", allowed: AUTO_RESOLVABLE })
  // Spending AI credits (draft, auto) and answering customers automatically are the owner's decisions.
  const widening = (ai !== "off" && cur.ai === "off") || (ai === "auto" && cur.ai !== "auto") || (ai === "auto" && cats.some((x) => !cur.auto_resolve_categories.includes(x)))
  if (widening && !isOwner(v)) throw new FouladError("forbidden", ai === "auto" ? "Only the business owner can let Maryam answer customers automatically" : "Only the business owner can turn on Maryam's AI triage and drafting", { reason: "owner_required" })
  const next = { ai, auto_resolve_categories: [...new Set(cats)] }
  await writeTenantSettingKeys(c, v.tenantId!, { helpdesk: next })
  return { ...next, auto_resolvable_categories: AUTO_RESOLVABLE, changed: JSON.stringify(next) !== JSON.stringify(cur) }
}

export function customerViewer(customerId: string, tenantId: string | null): Viewer {
  const actor = { type: "customer", id: customerId, scopes: "", platformAdmin: false, platformRole: false, memberships: {}, context: "merchant" } as unknown as Actor
  return { party: "customer", actor, customerId, tenantId: tenantId ?? undefined }
}

/* ------------------------------------------------------------------ H2: escalation */

const reasonText = (r: unknown) => {
  const t = typeof r === "string" ? r.trim() : ""
  if (t.length < 3 || t.length > 300) throw new FouladError("invalid_input", "Give a reason (3 to 300 characters)", { reason: "reason_required" })
  return t
}
export const SEDRA_JOINED_TEXT = "Sedra support joined the conversation · انضم دعم سيدرا إلى المحادثة"

/** Q5: the business (support.manage) or the customer (after 48 hours without a reply) brings Sedra support in. */
export async function escalateConversation(c: C, v: Viewer, id: string, i: { reason?: string }) {
  if (v.party === "sedra") throw new FouladError("forbidden", "Sedra support is already a party", { reason: "not_a_party" })
  if (isMachine(v)) throw new FouladError("forbidden", "Assistants cannot escalate; a person decides", { reason: "missing_permission", permission: "support.manage" })
  if (v.party === "business") need(permsOf(v), "manage")
  const conv = await loadConversation(c, v, id)
  if (conv.kind !== "customer_business") throw new FouladError("conflict", "Only customer conversations are escalated", { reason: "invalid_transition", current_status: conv.status, allowed_next: [] })
  const reason = reasonText(i.reason)
  if (conv.escalated) return { ...(await getConversation(c, v, conv.id, { limit: 1 })), already: true }
  if (conv.status === "closed") throw new FouladError("conflict", "This conversation is closed. Reopen it or start a new one.", { reason: "conversation_closed" })
  if (v.party === "customer" && !customerMayEscalate(conv)) {
    const availableAt = conv.last_customer_message_at && !(ms(conv.last_business_reply_at) > ms(conv.last_customer_message_at)) ? new Date(ms(conv.last_customer_message_at) + CUSTOMER_ESCALATION_WAIT_MS).toISOString() : null
    throw new FouladError("conflict", "You can ask Sedra support to join 48 hours after your last message if the business has not replied", { reason: "escalation_too_early", available_at: availableAt })
  }
  const at = now()
  const actor = historyActor(v, await actorName(c, v))
  const escalation = { at: at.toISOString(), by: { party: v.party, id: v.party === "customer" ? v.customerId : v.actor.id }, reason }
  const history = pushHistory(conv.history, { type: "escalation", at: at.toISOString(), actor, reason })
  const w = await writeMessage(c, v, conv, { text: SEDRA_JOINED_TEXT, visibility: "public", origin: "system", extraPatch: { escalated: true, escalated_at: at, escalation, history } })
  await notifySedra(c, w.conv, "conversation.escalated", conv.subject)
  if (v.party === "customer") await notifyBusiness(c, w.conv, await businessRecipients(c, conv.tenant_id), "conversation.escalated")
  return { ...(await getConversation(c, v, conv.id, { limit: 5 })), already: false }
}

/** Sedra administration hands the conversation back to the business; Sedra's messages stay in the history. */
export async function deescalateConversation(c: C, v: Viewer, id: string, i: { reason?: string }) {
  if (v.party !== "sedra") throw new FouladError("forbidden", "Only Sedra support de-escalates", { reason: "not_a_party" })
  const conv = await loadConversation(c, v, id)
  const reason = reasonText(i.reason)
  const at = now()
  const history = pushHistory(conv.history, { type: "deescalation", at: at.toISOString(), actor: historyActor(v, await actorName(c, v)), reason })
  const escalation = { ...(conv.escalation ?? {}), deescalated_at: at.toISOString(), deescalation_reason: reason }
  const updated = await svc(c).updateHelpdeskConversations({ id: conv.id, escalated: false, escalation, history })
  await notifyBusiness(c, updated, await businessRecipients(c, conv.tenant_id), "conversation.status_changed")
  return { conversation_id: conv.id, escalated: false, already: false }
}

/* ------------------------------------------------------------------ H2: Maryam drafts and AI state */

async function loadDraft(c: C, v: Viewer, messageId: string) {
  need(permsOf(v), "reply")
  if (isMachine(v) || v.party !== "business") throw new FouladError("forbidden", "A person of the business sends or discards drafts", { reason: "missing_permission", permission: "support.reply" })
  const [m] = await svc(c).listHelpdeskMessages({ id: messageId }, { take: 1 })
  if (!m || m.visibility !== "draft" || m.deleted) throw new FouladError("not_found", "Draft not found")
  const conv = await loadConversation(c, v, m.conversation_id)
  return { m, conv }
}

/** A person sends Maryam's (or an assistant's) draft, as written or edited; it goes out as the person's message. */
export async function sendDraft(c: C, v: Viewer, messageId: string, i: { text?: string } = {}) {
  const { m, conv } = await loadDraft(c, v, messageId)
  if (conv.status === "closed") throw new FouladError("conflict", "This conversation is closed. Reopen it or start a new one.", { reason: "conversation_closed" })
  const text = cleanText(i.text ?? m.text)
  await svc(c).updateHelpdeskMessages({ id: m.id, deleted: true, original_text: m.text, text: "" })
  const at = now()
  const history = pushHistory(conv.history, { type: "draft_sent", at: at.toISOString(), actor: historyActor(v, await actorName(c, v)), draft_id: m.id, edited: text !== m.text })
  const suggestion = conv.suggestion?.draft_message_id === m.id ? { ...conv.suggestion, draft_message_id: null, sent_at: at.toISOString() } : conv.suggestion
  const w = await writeMessage(c, v, conv, { text, visibility: "public", extraPatch: { history, suggestion, ...(conv.ai_state === "handoff_requested" ? { ai_state: "active", ai_reason: null } : {}) } })
  await notifyOtherParty(c, v, w.conv, "conversation.message", conv.subject)
  return { message: (await messagesView(c, v, [w.msg]))[0], already: false }
}

export async function discardDraft(c: C, v: Viewer, messageId: string) {
  const { m, conv } = await loadDraft(c, v, messageId)
  await svc(c).updateHelpdeskMessages({ id: m.id, deleted: true, original_text: m.text, text: "" })
  if (conv.suggestion?.draft_message_id === m.id) await svc(c).updateHelpdeskConversations({ id: conv.id, suggestion: { ...conv.suggestion, draft_message_id: null, discarded_at: now().toISOString() } })
  return { message_id: m.id, discarded: true }
}

/** Q11.3: pause or resume Maryam on one conversation (support.reply). */
export async function setConversationAi(c: C, v: Viewer, id: string, state: "paused" | "active") {
  need(permsOf(v), "reply")
  if (isMachine(v) || v.party !== "business") throw new FouladError("forbidden", "A person of the business controls Maryam", { reason: "missing_permission", permission: "support.reply" })
  const conv = await loadConversation(c, v, id)
  if (!conv.ai_state) throw new FouladError("conflict", "Maryam is off for this conversation", { reason: "ai_off" })
  if (conv.ai_state === state) return { conversation_id: conv.id, ai_state: state, already: true }
  const at = now()
  const history = pushHistory(conv.history, { type: "ai", from: conv.ai_state, to: state, at: at.toISOString(), actor: historyActor(v, await actorName(c, v)), reason: null })
  await svc(c).updateHelpdeskConversations({ id: conv.id, ai_state: state, ai_reason: state === "paused" ? "paused_by_person" : null, history })
  return { conversation_id: conv.id, ai_state: state, already: false }
}

/* ------------------------------------------------------------------ H2: customer email and triage hook */

/** One email per unread stretch: the customer is emailed about a reply, then not again until they read it. No message text. */
async function notifyCustomer(c: C, conv: any) {
  if (!conv.customer_id) return
  try {
    const [r] = await svc(c).listHelpdeskReadStates({ conversation_id: conv.id, user_id: conv.customer_id }, { take: 1 })
    if (conv.customer_notified_at && ms(r?.read_at) < ms(conv.customer_notified_at)) return
    const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: conv.customer_id }, { take: 1, select: ["id", "email"] })
    if (!cu?.email) return
    const bn = (await businessName(c, conv.tenant_id)) ?? "the store"
    await svc(c).updateHelpdeskConversations({ id: conv.id, customer_notified_at: now() })
    await sendEmail(c, {
      to: cu.email,
      tenantId: conv.tenant_id ?? undefined,
      subject: `New reply from ${bn}`,
      text: `${bn} replied to your message "${String(conv.subject).slice(0, 80)}".\n\nRead it in your Sedra account: https://sedra.one/account/conversations/${conv.id}\n\n${bn} رد على رسالتك. اقرأ الرد في حسابك على سيدرا.`,
    })
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] helpdesk customer email skipped: ${e?.details?.reason ?? e?.message ?? e}`) } catch { /* no logger */ }
  }
}

/** After a message: Maryam's triage runs in the background (helpdesk-triage.ts); it never delays or fails the write. */
function afterWrite(c: C, conv: any, msg: any) {
  try {
    const { onMessage } = require("./helpdesk-triage")
    onMessage(c, conv, msg)
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] helpdesk triage not scheduled: ${e?.message ?? e}`) } catch { /* no logger */ }
  }
}

export { loadConversation as loadConversationFor, notifyBusiness, businessRecipients, pushHistory, customerName, businessName, svc as helpdeskService, notifyCustomer as notifyCustomerAbout }
