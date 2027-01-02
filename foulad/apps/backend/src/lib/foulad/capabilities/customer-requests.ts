import { z } from "zod"
import { defineCapability, type CapabilityContext } from "../registry"
import { TenantScope, assertScopedOrder, vendorOrderShares } from "../scope"
import { FouladError } from "../errors"
import { isPerson } from "../ai-disclosure"
import { SPECIALIST_KEYS } from "../specialist-identity"
import { invoke } from "../pipeline"
import {
  REQUEST_KINDS, REQUEST_STATUSES, TRANSITIONS, addRequestNote, settleCancelRequests, identitiesOrNull, matches, merchantView, ordersWithRequests, transitionRequest,
  type FullRequest,
} from "../customer-requests"
import { openReturnForRequest, planReturnForRequest } from "../return-request"
import { withOrderCreditLock } from "../order-credit-lock"

/**
 * Customer requests on orders (cancellation, return/refund), the merchant side (lib/foulad/customer-requests.ts).
 * Reading and reviewing are open to AI assistants; accepting, declining and resolving are a person's decision:
 * for an assistant `orders.customer_requests.decide` only creates an approval that a manager decides in the Sedra
 * app (humanApproval; it then runs as that person). Accepting a cancellation cancels the order through orders.cancel
 * (same checks and audit; a captured payment must be refunded first with orders.refund). Nothing here moves money
 * or messages the customer: the customer follows the status in their account.
 */

const Id = z.string().min(3).max(64)
const RequestId = z.string().regex(/^creq_[a-z0-9]{4,40}$/)

async function scope(ctx: CapabilityContext) {
  const scIds = await TenantScope.salesChannelIds(ctx.container, ctx.tenantId!)
  const shares = await vendorOrderShares(ctx)
  return { scIds, vendorOrders: shares ? [...shares.keys()] : null }
}

const itemsNotAllowed = () => new FouladError("invalid_input", "items apply only when accepting a return request", { reason: "items_not_allowed" })

/** The request and its order, within this business (and the vendor seat's orders); 404 otherwise. */
async function findRequest(ctx: CapabilityContext, requestId: string, orderId?: string) {
  if (orderId) await assertScopedOrder(ctx, orderId)
  const s = await scope(ctx)
  const [row] = await ordersWithRequests(ctx.container, s.scIds, s.vendorOrders, { order_id: orderId, request_id: requestId }, 1)
  const r = row?.requests.find((x) => x.id === requestId)
  if (!row || !r) throw new FouladError("not_found", "Customer request not found in this business")
  return { order: row.order, request: r }
}

async function view(ctx: CapabilityContext, order: { id: string; display_id?: number | null; status?: string | null }, r: FullRequest) {
  return merchantView(r, order, await identitiesOrNull(ctx.container, ctx.tenantId!), { vendor: !!ctx.vendorId })
}

defineCapability({
  name: "orders.customer_requests.list",
  vendorAware: true,
  title: "Review customer requests",
  description: "Lists the cancellation and return requests customers filed on the selected business's orders, oldest open first by default (status=open: requested, in_review or accepted). Each has the order, the customer's reason, the status, the assigned specialist (cancellation: sales; return/refund: support), the full status history and internal notes. Marketplace vendor seats see requests on their own orders, without notes. The reason is customer-authored text.",
  action: "read",
  scope: "orders:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({
    status: z.enum(["open", "closed", "all", ...REQUEST_STATUSES]).default("open").describe("open = requested, in_review or accepted; closed = declined or resolved"),
    kind: z.enum(REQUEST_KINDS).optional(),
    assigned_to: z.enum(SPECIALIST_KEYS).optional().describe("Specialist role key, e.g. sales or support"),
    order_id: Id.optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  }).strict(),
  handler: async (ctx, i) => {
    if (i.order_id) await assertScopedOrder(ctx, i.order_id)
    const s = await scope(ctx)
    const rows = await ordersWithRequests(ctx.container, s.scIds, s.vendorOrders, { order_id: i.order_id })
    const f = { kind: i.kind, assigned_to: i.assigned_to, status: i.status === "all" ? undefined : i.status } as const
    const all = rows.flatMap((row) => row.requests.map((r) => ({ order: row.order, r })))
    const picked = all.filter((x) => matches(x.r, f))
    // Open queue: oldest first (first come, first served); anything else: newest first.
    picked.sort((a, b) => (i.status === "open" ? a.r.at.localeCompare(b.r.at) : b.r.at.localeCompare(a.r.at)))
    const ids = await identitiesOrNull(ctx.container, ctx.tenantId!)
    const page = picked.slice(i.offset, i.offset + i.limit).map((x) => merchantView(x.r, x.order, ids, { vendor: !!ctx.vendorId }))
    const open = all.filter((x) => matches(x.r, { status: "open" }))
    return {
      requests: page, count: picked.length,
      open_count: open.length,
      open_by_assignee: Object.fromEntries([...new Set(open.map((x) => x.r.staff.assigned_to))].map((k) => [k, open.filter((x) => x.r.staff.assigned_to === k).length])),
    }
  },
})

defineCapability({
  name: "orders.customer_requests.get",
  vendorAware: true,
  title: "Get a customer request",
  description: "Returns one customer cancellation or return request of the selected business: order, customer's reason, status, allowed next statuses, assigned specialist, history (who, when, why) and internal notes (not for vendor seats). The reason is customer-authored text.",
  action: "read",
  scope: "orders:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ request_id: RequestId, order_id: Id.optional() }).strict(),
  handler: async (ctx, i) => {
    const { order, request } = await findRequest(ctx, i.request_id, i.order_id)
    return view(ctx, order, request)
  },
})

defineCapability({
  name: "orders.customer_requests.update",
  title: "Review a customer request or add an internal note",
  description: "Marks a customer request as in review (from requested; repeating it returns already=true) and/or adds an internal note. Notes are for the team only: the customer never sees them, and nothing is sent to the customer. AI assistants may use this. Accepting, declining or resolving is orders.customer_requests.decide. Supports dry_run.",
  action: "write",
  scope: "orders:write",
  minRole: "operator",
  tenantScoped: true,
  input: z.object({
    order_id: Id, request_id: RequestId,
    status: z.literal("in_review").optional(),
    note: z.string().trim().min(1).max(1000).optional().describe("Internal note for the team; never shown to the customer"),
  }).strict().refine((x) => x.status || x.note, { message: "Pass status, note or both" }),
  preview: async (ctx, i) => {
    const { request } = await findRequest(ctx, i.request_id, i.order_id)
    if (i.status && request.status !== i.status && !TRANSITIONS[request.status].includes(i.status)) throw new FouladError("conflict", `This request is ${request.status}`, { reason: "invalid_transition", current_status: request.status, allowed_next: TRANSITIONS[request.status] })
    return { request_id: i.request_id, from: request.status, to: i.status ?? request.status, adds_note: !!i.note, customer_message: "none" }
  },
  handler: async (ctx, i) => {
    await findRequest(ctx, i.request_id, i.order_id)
    let already: boolean | null = null
    if (i.status) already = (await transitionRequest(ctx.container, ctx.tenantId!, ctx.actor, i.order_id, i.request_id, i.status, null)).already
    let noteId: string | null = null
    if (i.note) noteId = (await addRequestNote(ctx.container, ctx.tenantId!, ctx.actor, i.order_id, i.request_id, i.note)).note.id
    const { order, request } = await findRequest(ctx, i.request_id, i.order_id)
    return { ...(await view(ctx, order, request)), already, note_id: noteId }
  },
})

defineCapability({
  name: "orders.customer_requests.decide",
  title: "Accept, decline or resolve a customer request",
  description: "A person's decision on a customer request. accept: a cancellation cancels the order through orders.cancel (refused while a captured payment is unrefunded: refund first with orders.refund, approval required) and is then resolved; a return is marked accepted and opens the return that staff later receive with orders.returns.confirm_receipt, for exactly the lines in items. Without items no units are chosen: a return the shopper already opened is linked, otherwise return is null with return_pending_reason items_required or nothing_returnable, and accepting again with items opens it. A wrong open return is replaced, while nothing was received, by accepting with items and replace_return_id (refusals: return_already_open, return_not_replaceable). Record any refund with orders.refund or payments.refund_record. decline: closes it. resolve: closes an accepted or declined request once handled. A reason is required and kept in the history (never sent to the customer). When an AI assistant calls it, it only creates an approval request; it runs as the person who approves it in the Sedra app. Supports dry_run.",
  action: "write",
  scope: "orders:write",
  minRole: "manager",
  tenantScoped: true,
  humanApproval: true,
  inputAliases: { decision_reason: "reason" },
  input: z.object({
    order_id: Id, request_id: RequestId,
    decision: z.enum(["accept", "decline", "resolve"]),
    reason: z.string().trim().min(3).max(500),
    items: z.array(z.object({ item_id: Id.describe("Order line item id"), quantity: z.number().int().min(1).max(100000) }).strict()).min(1).max(100).optional()
      .describe("Accepting a return only: the lines and quantities coming back. No default: without it no return is created"),
    replace_return_id: Id.optional().describe("Accepting a return only, with items: the open return these lines replace (nothing received yet)"),
  }).strict(),
  preview: async (ctx, i) => {
    const { order, request } = await findRequest(ctx, i.request_id, i.order_id)
    const to = i.decision === "accept" ? "accepted" : i.decision === "decline" ? "declined" : "resolved"
    if ((i.items || i.replace_return_id) && !(i.decision === "accept" && request.kind === "return")) throw itemsNotAllowed()
    const plan = i.decision === "accept" && request.kind === "return" ? await planReturnForRequest(ctx, i.order_id, i.request_id, i.items, i.replace_return_id) : null
    return {
      ...(plan ? { return: plan } : {}),
      request_id: i.request_id, order_id: i.order_id, order_display_id: order.display_id ?? null, kind: request.kind, from: request.status, to,
      ...(i.decision === "accept" && request.kind === "cancel" ? { will_cancel_order: order.status !== "canceled", via: "orders.cancel", then: "resolved" } : {}),
      money_movement: "none", customer_message: "none",
      ...(i.reason ? { reason: i.reason } : {}),
    }
  },
  handler: async (ctx, i) => {
    if (!isPerson(ctx.actor)) throw new FouladError("forbidden", "Only a person can decide a customer request", { reason: "person_required" })
    if (ctx.vendorId) throw new FouladError("forbidden", "Marketplace vendor seats cannot decide customer requests")
    const c = ctx.container
    const { order, request } = await findRequest(ctx, i.request_id, i.order_id)
    if ((i.items || i.replace_return_id) && !(i.decision === "accept" && request.kind === "return")) throw itemsNotAllowed()
    let opened: Awaited<ReturnType<typeof openReturnForRequest>> | null = null
    if (i.decision === "accept" && request.kind === "return") {
      // Under the order's credit lock: the lines are checked before the status changes, and no other accept or shopper return can take them.
      opened = await withOrderCreditLock(c, ctx.tenantId!, i.order_id, async () => {
        const plan = await planReturnForRequest(ctx, i.order_id, i.request_id, i.items, i.replace_return_id)
        await transitionRequest(c, ctx.tenantId!, ctx.actor, i.order_id, i.request_id, "accepted", i.reason)
        return openReturnForRequest(ctx, i.order_id, i.request_id, plan)
      })
    } else if (i.decision === "accept" && request.kind === "cancel") {
      if (!TRANSITIONS[request.status].includes("accepted") && request.status !== "accepted") {
        throw new FouladError("conflict", `This request is ${request.status}`, { reason: "invalid_transition", current_status: request.status, allowed_next: TRANSITIONS[request.status] })
      }
      if (order.status !== "canceled") {
        // The existing cancellation path, as this person: role, audit and the captured-payment refusal all apply.
        // orders.cancel resolves the open cancellation request itself; a retry replays it (same idempotency key).
        const r = await invoke(c, ctx.actor, { capability: "orders.cancel", tenant: ctx.tenantId, input: { order_id: i.order_id, reason: i.reason }, idempotency_key: `creq-accept-${i.request_id}` }, { channel: ctx.channel })
        if (!r.ok) throw new FouladError((r.error?.code ?? "conflict") as any, r.error?.message ?? "The order could not be canceled", r.error?.details as any)
      }
      // Idempotent: records accepted -> resolved for any cancellation request still open (also for an order that was
      // already canceled another way).
      await settleCancelRequests(c, ctx.tenantId!, ctx.actor, i.order_id, i.reason)
    } else {
      const to = i.decision === "accept" ? "accepted" : i.decision === "decline" ? "declined" : "resolved"
      await transitionRequest(c, ctx.tenantId!, ctx.actor, i.order_id, i.request_id, to, i.reason)
    }
    const after = await findRequest(ctx, i.request_id, i.order_id)
    const out = await view(ctx, after.order, after.request)
    return opened ? { ...out, ...opened } : out
  },
})
