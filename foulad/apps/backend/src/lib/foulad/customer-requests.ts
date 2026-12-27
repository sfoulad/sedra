import crypto from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { audit } from "./admin-audit"
import { identitiesFor, type Identity, type SpecialistKey } from "./specialist-identity"
import { resolveNotificationActions } from "./notification-meta"

/**
 * Customer requests on orders (cancellation, return/refund): the merchant side of what shoppers file with
 * `POST /sedra/customer/account/orders/{id}/request` (account-center.ts requestOnOrder).
 *
 * Storage: the order row, under two metadata keys (no new table, no migration):
 * - `customer_requests` (shopper-visible, unchanged shape plus `updated_at`): [{ id, kind, reason, status, at, updated_at? }].
 *   No staff identities and no internal notes are ever written here.
 * - `sedra_customer_requests` (STAFF ONLY; stripped from every store response by store-order-redaction.ts):
 *   { [request_id]: { assigned_to, history: [{ from, to, at, by, reason }], notes: [{ id, at, by, text }], notified_at } }.
 * Every write is a compare-and-swap on both keys in one UPDATE (the row lock serializes writers and a lost race is
 * retried on fresh data), so concurrent transitions, notes and new shopper requests never overwrite each other, and
 * other metadata keys are never touched.
 *
 * Requests stored before this change (no staff entry) are read as `requested`, assigned by kind, with a one-entry
 * history from the shopper's own record; the stored record is never rewritten, only extended on the next transition.
 *
 * Lifecycle (status keeps the original "requested" value for API compatibility; it is the open state):
 *   requested -> in_review -> accepted | declined -> resolved     (requested -> accepted | declined is allowed too)
 * Open = requested, in_review, accepted (accepted still needs the follow-up: the return and any refund).
 * A cancellation is accepted only through orders.cancel, which then resolves it in the same step.
 */

export const REQUEST_KINDS = ["cancel", "return"] as const
export type RequestKind = (typeof REQUEST_KINDS)[number]
export const REQUEST_STATUSES = ["requested", "in_review", "accepted", "declined", "resolved"] as const
export type RequestStatus = (typeof REQUEST_STATUSES)[number]
export const OPEN_STATUSES: readonly RequestStatus[] = ["requested", "in_review", "accepted"]
export const TRANSITIONS: Record<RequestStatus, RequestStatus[]> = {
  requested: ["in_review", "accepted", "declined"],
  in_review: ["accepted", "declined"],
  accepted: ["resolved"],
  declined: ["resolved"],
  resolved: [],
}
/** Who handles each kind, by specialist role key (display names come from specialist-identity.ts). */
export const ROLE_FOR_KIND: Record<RequestKind, SpecialistKey> = { cancel: "sales", return: "support" }
export const STAFF_KEY = "sedra_customer_requests"
/** Short labels for apps and the storefront (merchant and shopper wording is the same). */
export const STATUS_LABELS: Record<RequestStatus, { en: string; ar: string }> = {
  requested: { en: "Received", ar: "تم الاستلام" },
  in_review: { en: "In review", ar: "قيد المراجعة" },
  accepted: { en: "Accepted", ar: "مقبول" },
  declined: { en: "Declined", ar: "مرفوض" },
  resolved: { en: "Resolved", ar: "تمت المعالجة" },
}
export const KIND_LABELS: Record<RequestKind, { en: string; ar: string }> = {
  cancel: { en: "Cancellation", ar: "إلغاء" },
  return: { en: "Return", ar: "إرجاع" },
}
export const MAX_NOTES = 50

export type Stored = { id: string; kind: RequestKind; reason: string; status: string; at: string; updated_at?: string }
export type HistoryEntry = { from: RequestStatus | null; to: RequestStatus; at: string; by: string; reason: string | null }
export type Note = { id: string; at: string; by: string; text: string }
export type ReturnLine = { item_id: string; quantity: number }
export type StaffEntry = { assigned_to: SpecialistKey; history: HistoryEntry[]; notes: Note[]; notified_at?: string | null; return_id?: string | null; return_items?: ReturnLine[] | null }
export type FullRequest = Stored & { status: RequestStatus; staff: StaffEntry; legacy: boolean }

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const isOpen = (s: string) => (OPEN_STATUSES as readonly string[]).includes(s)
export const isOpenStatus = isOpen
const statusOf = (s: unknown): RequestStatus => ((REQUEST_STATUSES as readonly string[]).includes(String(s)) ? (s as RequestStatus) : "requested")
const kindOf = (k: unknown): RequestKind => (k === "return" ? "return" : "cancel")
export const actorRef = (actor: { type: string; id: string }) => `${actor.type}:${actor.id}`
export const actionRefFor = (requestId: string) => `customer_request:${requestId}`

/** The shopper array as stored (a missing or malformed value reads as empty, like the filing SQL). */
export function storedRequests(metadata: any): Stored[] {
  const v = metadata?.customer_requests
  return Array.isArray(v) ? v.filter((r) => r && typeof r === "object" && typeof r.id === "string") : []
}
function staffMap(metadata: any): Record<string, StaffEntry> {
  const v = metadata?.[STAFF_KEY]
  return v && typeof v === "object" && !Array.isArray(v) ? v : {}
}

/** Merges the shopper record with its staff entry; a request without one (stored before this change) is synthesized. */
export function fullRequests(metadata: any): FullRequest[] {
  const staff = staffMap(metadata)
  return storedRequests(metadata).map((r) => {
    const kind = kindOf(r.kind)
    const s = staff[r.id]
    const entry: StaffEntry = s && Array.isArray(s.history)
      ? { assigned_to: s.assigned_to ?? ROLE_FOR_KIND[kind], history: s.history, notes: Array.isArray(s.notes) ? s.notes : [], notified_at: s.notified_at ?? null, return_id: s.return_id ?? null, return_items: s.return_items ?? null }
      : { assigned_to: ROLE_FOR_KIND[kind], history: [{ from: null, to: "requested", at: r.at, by: "customer", reason: null }], notes: [], notified_at: s?.notified_at ?? null }
    return { ...r, kind, status: statusOf(r.status), staff: entry, legacy: !s || !Array.isArray(s.history) }
  })
}

/* ------------------------------------------------------------------ views */

export type Assignee = { key: SpecialistKey; specialist_id: string | null; display_name: string; role: { en: string; ar: string } }
export function assigneeOf(key: SpecialistKey, ids: Identity[] | null): Assignee {
  const id = ids?.find((x) => x.key === key)
  return { key, specialist_id: id?.specialist_id ?? null, display_name: id?.name.en ?? key, role: id?.role ?? { en: key, ar: key } }
}
export const identitiesOrNull = (c: any, tenantId: string) => identitiesFor(c, tenantId).catch(() => null)

/** What a shopper may see: never staff identities, assignment, history or notes. */
export function customerView(r: Stored | FullRequest) {
  const status = statusOf(r.status), kind = kindOf(r.kind)
  return { id: r.id, kind, status, reason: r.reason, at: r.at, updated_at: r.updated_at ?? r.at, open: isOpen(status), status_label: STATUS_LABELS[status], kind_label: KIND_LABELS[kind] }
}

/** Compact summary for orders.list / orders.get rows. */
export function requestSummary(metadata: any, ids: Identity[] | null) {
  const all = fullRequests(metadata)
  return {
    customer_requests: all.map((r) => ({ id: r.id, kind: r.kind, status: r.status, status_label: STATUS_LABELS[r.status], open: isOpen(r.status), requested_at: r.at, updated_at: r.updated_at ?? r.at, assigned_to: assigneeOf(r.staff.assigned_to, ids) })),
    open_customer_requests: all.filter((r) => isOpen(r.status)).length,
  }
}

/** Merchant view. Marketplace vendor seats get no notes and no actor identities (like the order note and history). */
export function merchantView(r: FullRequest, order: { id: string; display_id?: number | null; status?: string | null }, ids: Identity[] | null, opts: { vendor?: boolean } = {}) {
  return {
    id: r.id, order_id: order.id, order_display_id: order.display_id ?? null, order_status: order.status ?? null,
    kind: r.kind, kind_label: KIND_LABELS[r.kind], status: r.status, status_label: STATUS_LABELS[r.status], open: isOpen(r.status), allowed_next: TRANSITIONS[r.status],
    reason: r.reason, requested_at: r.at, updated_at: r.updated_at ?? r.at,
    assigned_to: assigneeOf(r.staff.assigned_to, ids),
    history: r.staff.history.map((h) => (opts.vendor ? { from: h.from, to: h.to, at: h.at } : { from: h.from, to: h.to, at: h.at, actor: h.by, reason: h.reason })),
    notes: opts.vendor ? [] : r.staff.notes.map((n) => ({ id: n.id, at: n.at, actor: n.by, text: n.text })),
    legacy_record: r.legacy,
    return_id: r.staff.return_id ?? null, return_items: r.staff.return_items ?? null,
  }
}

/* ------------------------------------------------------------------ atomic writes */

/**
 * Compare-and-swap of both keys on one order. `fn` receives the current (merged) requests and returns the new
 * shopper array and staff map, or null when nothing should change. Retries on a lost race with fresh data.
 */
async function mutate<T>(c: any, orderId: string, fn: (cur: { stored: Stored[]; staff: Record<string, StaffEntry>; metadata: any }) => { stored: Stored[]; staff: Record<string, StaffEntry>; result: T } | { result: T; unchanged: true }): Promise<T> {
  const M = `(case when jsonb_typeof(metadata) = 'object' then metadata else '{}'::jsonb end)`
  for (let attempt = 0; attempt < 8; attempt++) {
    const { rows } = await pg(c).raw(`select metadata->'customer_requests' as reqs, metadata->'${STAFF_KEY}' as staff from "order" where id = ? and deleted_at is null`, [orderId])
    if (!rows.length) throw new FouladError("not_found", "Order not found")
    const before = { customer_requests: rows[0].reqs ?? undefined, [STAFF_KEY]: rows[0].staff ?? undefined }
    const out = fn({ stored: storedRequests(before), staff: { ...staffMap(before) }, metadata: before })
    if ("unchanged" in out) return out.result
    const j = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v))
    const { rows: done } = await pg(c).raw(
      `update "order" set metadata = jsonb_set(jsonb_set(${M}, '{customer_requests}', ?::jsonb, true), '{${STAFF_KEY}}', ?::jsonb, true), updated_at = now()
        where id = ? and deleted_at is null
          and (${M}->'customer_requests') is not distinct from ?::jsonb
          and (${M}->'${STAFF_KEY}') is not distinct from ?::jsonb
        returning id`,
      [JSON.stringify(out.stored), JSON.stringify(out.staff), orderId, j(rows[0].reqs), j(rows[0].staff)])
    if (done.length) return out.result
  }
  throw new FouladError("conflict", "This request is being changed by someone else. Try again.", { reason: "concurrent_update" })
}

function locate(stored: Stored[], staff: Record<string, StaffEntry>, requestId: string) {
  const all = fullRequests({ customer_requests: stored, [STAFF_KEY]: staff })
  const r = all.find((x) => x.id === requestId)
  if (!r) throw new FouladError("not_found", "Customer request not found")
  return r
}

export type Actorish = { type: string; id: string; context?: string; qaSession?: boolean; [k: string]: any }

/**
 * Moves a request to `to` (one step, validated against TRANSITIONS). Repeating the current status is a no-op
 * (`already: true`). Appends to the history, stamps `updated_at`, audits, and clears the merchant's
 * "requires action" notification when a person acted.
 */
export async function transitionRequest(c: any, tenantId: string, actor: Actorish, orderId: string, requestId: string, to: RequestStatus, reason: string | null) {
  const at = new Date().toISOString()
  const res = await mutate(c, orderId, ({ stored, staff }) => {
    const r = locate(stored, staff, requestId)
    if (r.status === to) return { unchanged: true as const, result: { request: r, from: r.status, already: true } }
    if (!TRANSITIONS[r.status].includes(to)) {
      throw new FouladError("conflict", `This request is ${r.status.replace("_", " ")}; it cannot move to ${to.replace("_", " ")}.`, { reason: "invalid_transition", current_status: r.status, allowed_next: TRANSITIONS[r.status] })
    }
    const entry: StaffEntry = { ...r.staff, history: [...r.staff.history, { from: r.status, to, at, by: actorRef(actor), reason: reason ? reason.slice(0, 500) : null }] }
    const nextStored = stored.map((x) => (x.id === requestId ? { ...x, status: to, updated_at: at } : x))
    const updated: FullRequest = { ...r, status: to, updated_at: at, staff: entry, legacy: false }
    return { stored: nextStored, staff: { ...staff, [requestId]: entry }, result: { request: updated, from: r.status, already: false } }
  })
  if (!res.already) {
    await audit(c, actor as any, tenantId, `orders.customer_request.${to}`, "write", { order_id: orderId, request_id: requestId, from: res.from, to, reason }, { request_id: requestId, status: to })
    if (actor.type === "user") await resolveNotificationActions(c, [actionRefFor(requestId)])
  }
  return res
}

/** Appends an internal note (never shown to the shopper). */
export async function addRequestNote(c: any, tenantId: string, actor: Actorish, orderId: string, requestId: string, text: string) {
  const at = new Date().toISOString()
  const note: Note = { id: `crn_${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`, at, by: actorRef(actor), text: text.slice(0, 1000) }
  const r = await mutate(c, orderId, ({ stored, staff }) => {
    const cur = locate(stored, staff, requestId)
    if (cur.staff.notes.length >= MAX_NOTES) throw new FouladError("conflict", `At most ${MAX_NOTES} notes per request.`, { reason: "note_limit" })
    const entry: StaffEntry = { ...cur.staff, notes: [...cur.staff.notes, note] }
    return { stored, staff: { ...staff, [requestId]: entry }, result: { ...cur, staff: entry, legacy: false } as FullRequest }
  })
  await audit(c, actor as any, tenantId, "orders.customer_request.note", "write", { order_id: orderId, request_id: requestId }, { note_id: note.id })
  return { request: r, note }
}

/** Records which Medusa return (and lines) an accepted return request opened. Idempotent. */
export async function linkRequestReturn(c: any, orderId: string, requestId: string, returnId: string, items: ReturnLine[]) {
  await mutate(c, orderId, ({ stored, staff }) => {
    const r = locate(stored, staff, requestId)
    if (r.staff.return_id === returnId) return { unchanged: true as const, result: null }
    return { stored, staff: { ...staff, [requestId]: { ...r.staff, return_id: returnId, return_items: items } }, result: null }
  })
}

/**
 * Once-only claim for the "new request" notification (event redelivery or a duplicate event never notifies twice).
 * Returns the request when this caller won the claim, null otherwise.
 */
export async function claimNotification(c: any, orderId: string, requestId: string): Promise<FullRequest | null> {
  return mutate(c, orderId, ({ stored, staff }) => {
    const r = stored.find((x) => x.id === requestId) ? locate(stored, staff, requestId) : null
    if (!r || r.staff.notified_at) return { unchanged: true as const, result: null }
    const entry: StaffEntry = { ...r.staff, notified_at: new Date().toISOString() }
    return { stored, staff: { ...staff, [requestId]: entry }, result: { ...r, staff: entry } as FullRequest }
  }).catch((e) => (e instanceof FouladError && e.code === "not_found" ? null : Promise.reject(e)))
}

/**
 * After an order is canceled (orders.cancel, by a person or an approved proposal): every open cancellation request
 * on it is accepted and resolved, attributed to the person who canceled it.
 */
export async function settleCancelRequests(c: any, tenantId: string, actor: Actorish, orderId: string, reason: string | null) {
  const { rows } = await pg(c).raw(`select metadata->'customer_requests' as reqs, metadata->'${STAFF_KEY}' as staff from "order" where id = ?`, [orderId])
  const open = fullRequests({ customer_requests: rows[0]?.reqs, [STAFF_KEY]: rows[0]?.staff }).filter((r) => r.kind === "cancel" && isOpen(r.status))
  const settled: string[] = []
  for (const r of open) {
    if (r.status !== "accepted") await transitionRequest(c, tenantId, actor, orderId, r.id, "accepted", reason)
    await transitionRequest(c, tenantId, actor, orderId, r.id, "resolved", "Order canceled")
    settled.push(r.id)
  }
  return settled
}

/* ------------------------------------------------------------------ merchant queries */

export type RequestFilter = { status?: "open" | "closed" | RequestStatus; kind?: RequestKind; assigned_to?: SpecialistKey; order_id?: string; request_id?: string }

/** Orders of the business (and of the vendor seat, when given) that carry customer requests: one query, newest first. */
export async function ordersWithRequests(c: any, scIds: string[], vendorOrderIds: string[] | null, f: { order_id?: string; request_id?: string }, cap = 1000) {
  if (!scIds.length || (vendorOrderIds && !vendorOrderIds.length)) return []
  const where = ["o.deleted_at is null", "o.is_draft_order = false", "o.sales_channel_id = any(?)",
    `(case when jsonb_typeof(o.metadata->'customer_requests') = 'array' then jsonb_array_length(o.metadata->'customer_requests') else 0 end) > 0`]
  const b: any[] = [scIds]
  if (vendorOrderIds) { where.push("o.id = any(?)"); b.push(vendorOrderIds) }
  if (f.order_id) { where.push("o.id = ?"); b.push(f.order_id) }
  if (f.request_id) { where.push(`o.metadata->'customer_requests' @> ?::jsonb`); b.push(JSON.stringify([{ id: f.request_id }])) }
  b.push(cap)
  const { rows } = await pg(c).raw(
    `select o.id, o.display_id, o.status, o.created_at, o.metadata->'customer_requests' as reqs, o.metadata->'${STAFF_KEY}' as staff
       from "order" o where ${where.join(" and ")} order by o.created_at desc limit ?`, b)
  return rows.map((r: any) => ({ order: { id: r.id, display_id: r.display_id, status: r.status }, requests: fullRequests({ customer_requests: r.reqs, [STAFF_KEY]: r.staff }) }))
}

export function matches(r: FullRequest, f: RequestFilter) {
  if (f.request_id && r.id !== f.request_id) return false
  if (f.kind && r.kind !== f.kind) return false
  if (f.assigned_to && r.staff.assigned_to !== f.assigned_to) return false
  if (f.status === "open") return isOpen(r.status)
  if (f.status === "closed") return !isOpen(r.status)
  if (f.status) return r.status === f.status
  return true
}
