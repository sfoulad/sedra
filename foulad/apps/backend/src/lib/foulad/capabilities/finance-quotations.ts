import { z } from "zod"
import { defineCapability } from "../registry"
import { QUOTE_STATES, convertQuotation, getQuotation, latestDraft, listQuotations, markQuotationLost, quotationPdfLink, saveQuotation, sendQuotation, type QuoteCtx } from "../erp/quotations"

/**
 * Quotations from the business's ERP (finance.quotations.*), Beta. ERP numbers every quotation and computes its totals and
 * VAT; Core only forwards what the person typed and shows ERP's answer. Reads need no feature flag: a business without an
 * active ERP binding gets 200 with `{ available: false, reason: "erp_not_active" }`, and one whose ERP does not support
 * quotations yet gets `reason: "erp_capability_missing"`; writes answer 409 with the same reason.
 *
 * AI may DRAFT (save), mark lost, convert and read: none moves money. SENDING releases the quotation to the customer
 * (ERP finalises its number and totals and the PDF becomes available), so it follows the rule of campaigns.schedule: a
 * "sensitive" action, where AI assistants only create an approval request that a person decides in the Sedra app.
 */
// Writes need the quotations.manage permission (default: operator and above; the business owner can change it per person).
// Reads need the operator role, the same people who prepare quotations by default. Vendor seats are refused.
// People: minRole viewer plus quotations.manage (default operator; the owner can grant it to a viewer per person), exactly as before.
// machineAccess: AI assistants hold no people permissions, so without it every assistant call was refused (403 missing_permission) although
// this file's contract says AI may draft, mark lost and convert, and that sending becomes an approval request. Machines skip the permission
// check, so machineMinRole (operator, the permission's default) is their gate: a viewer-seat assistant credential is refused.
const quoteGate = { minRole: "viewer" as const, permission: "quotations.manage" as const, machineAccess: true as const, machineMinRole: "operator" as const }
const quoteRead = { minRole: "operator" as const }
const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
const Id = z.string().regex(/^quo_[a-f0-9]{20}$/, "A quotation id (quo_...)")
const Amount = z.union([z.number(), z.string().max(16)])
const Line = z.union([
  z.object({ variant_id: z.string().min(3).max(64), qty: Amount, price: Amount }).strict(),
  z.object({ description: z.string().trim().min(1).max(140), qty: Amount, price: Amount, tax_class: z.enum(["standard", "zero", "exempt"]).optional() }).strict(),
])
const Save = z.object({
  id: Id.optional(),
  customer_id: z.string().min(3).max(64).optional(),
  customer_name: z.string().trim().min(1).max(140).optional(),
  date: DateStr.optional(),
  valid_until: DateStr,
  lines: z.array(Line).min(1).max(200),
  notes: z.string().max(1000).nullable().optional(),
}).strict()

const qctx = (ctx: any): QuoteCtx => ({ container: ctx.container, tenantId: ctx.tenantId!, actor: ctx.actor, requestId: ctx.requestId })
const base = (ctx: any) => `/sedra/app/businesses/${ctx.tenantId}`

defineCapability({
  name: "finance.quotations.save",
  title: "Draft or update a quotation",
  description: "Creates a quotation draft (no id) or updates one (id) as its next version, in ERP. Give the customer (customer_id of a business customer, or customer_name for a prospect), valid_until (YYYY-MM-DD), optional date (default today in the business timezone) and notes, and 1 to 200 lines: each either a product variant (variant_id) or free text (description, optional tax_class standard, zero or exempt), with qty and the unit price as decimal strings (BHD, at most 3 decimals). Core sends NO totals: ERP numbers the quotation and computes the net, VAT and grand total, returned as decimal strings in later reads once ERP has applied the event (the answer says pending until then). Only a draft can be edited; a sent quotation is frozen. Beta. Answers 409 erp_not_active where the business has no active accounting ledger and 409 erp_capability_missing while its ERP does not support quotations.",
  action: "write", scope: "orders:write", ...quoteGate, tenantScoped: true, planFeature: "quotations", returnsUntrustedContent: true,
  input: Save,
  preview: async (ctx, i) => ({ will: i.id ? "update_draft" : "create_draft", quotation_id: i.id ?? null, customer: i.customer_id ?? i.customer_name ?? null, valid_until: i.valid_until, lines: i.lines.length, note: "ERP numbers the quotation and computes the totals and VAT; none are calculated in Core." }),
  handler: async (ctx, i) => saveQuotation(qctx(ctx), i as any),
})

defineCapability({
  name: "finance.quotations.send",
  title: "Send a quotation",
  description: "Marks the latest version of a draft quotation as sent: ERP submits it (its number and totals become final, the quotation can no longer be edited) and its PDF becomes available to share with the customer. Core does not email anything itself. Because it releases a document to a customer, AI assistants only create an approval request; a person approves it in the Sedra app. Beta. 409 erp_not_active or erp_capability_missing where ERP cannot do it.",
  // A write for people with quotations.manage (operators included); every AI assistant or integration call
  // becomes an approval request a person decides, since it releases a priced document to a customer.
  action: "write", scope: "orders:write", ...quoteGate, tenantScoped: true, planFeature: "quotations",
  apiClientApproval: { reason: "sending a quotation releases its prices to a customer", when: () => true },
  input: z.object({ id: Id }).strict(),
  // Bound to what send really sends (the newest saved draft); ERP's answer can still be of an older version.
  approvalBinding: (ctx, i) => latestDraft(ctx.container, ctx.tenantId!, i.id),
  preview: async (ctx, i) => {
    const r: any = await getQuotation(ctx.container, ctx.tenantId!, i.id)
    const latest = r.available ? await latestDraft(ctx.container, ctx.tenantId!, i.id) : null
    // ERP's totals are shown only when they are of the version that would be sent.
    const current = !latest || Number(r.quotation?.version) === latest.version
    return { quotation_id: i.id, will: "send", available: r.available, reason: r.reason ?? null, status: r.quotation?.status ?? null, version: latest?.version ?? r.quotation?.version ?? null,
      grand_total: current ? r.quotation?.grand_total ?? null : null, currency: current ? r.quotation?.currency ?? null : null,
      lines: latest?.draft?.lines ?? null, valid_until: latest?.draft?.valid_until ?? null }
  },
  handler: async (ctx, i) => sendQuotation(qctx(ctx), i.id, {}, ctx.reviewedContent as { event_id: string } | undefined),
})

defineCapability({
  name: "finance.quotations.lost",
  title: "Mark a quotation lost",
  description: "Marks a sent quotation as lost in ERP, with an optional reason (at most 140 characters). A converted quotation cannot be marked lost. Beta. 409 erp_not_active or erp_capability_missing where ERP cannot do it.",
  action: "write", scope: "orders:write", ...quoteGate, tenantScoped: true, planFeature: "quotations",
  inputAliases: { lost_reason: "reason" },
  input: z.object({ id: Id, reason: z.string().trim().max(140).optional() }).strict(),
  preview: async (_ctx, i) => ({ quotation_id: i.id, will: "mark_lost", reason: i.reason ?? null }),
  handler: async (ctx, i) => markQuotationLost(qctx(ctx), i.id, i.reason),
})

defineCapability({
  name: "finance.quotations.convert",
  title: "Convert a quotation to an order",
  description: "Links a SENT quotation to the Sedra order that fulfils it (create the order first, for example with orders.create from the quotation's lines, then give its order_id). ERP marks the quotation converted; it does not create a second invoice: the order's own invoice is the single accounting record and is reported on the quotation once it exists. The order must belong to this business and, when the quotation has a customer, to the same customer. A lost quotation cannot be converted. When an AI assistant or integration calls it, it creates an approval request that a manager or owner decides in the Sedra app. Beta.",
  action: "write", scope: "orders:write", ...quoteGate, tenantScoped: true, planFeature: "quotations",
  apiClientApproval: { reason: "converting a quotation commits the business to the customer", when: () => true },
  input: z.object({ id: Id, order_id: z.string().min(8).max(96) }).strict(),
  preview: async (_ctx, i) => ({ quotation_id: i.id, will: "link_to_order", order_id: i.order_id }),
  handler: async (ctx, i) => convertQuotation(qctx(ctx), i.id, i.order_id),
})

defineCapability({
  name: "finance.quotations.list",
  title: "Quotations",
  description: "Lists the business's quotations from its accounting ledger (Beta), newest activity first, with ERP's number, status (pending, failed, draft, sent, converted, lost, expired, cancelled, unknown), customer, valid_until and the net, VAT and grand totals ERP computed, as decimal strings. Filter by status and customer_id; page with limit and cursor (next_cursor). Where the business has no active accounting ledger the answer is { available: false, reason: erp_not_active } with no items, and { available: false, reason: erp_capability_missing } while its ERP does not support quotations; never an error and never a number.",
  action: "read", scope: "reports:read", ...quoteRead, tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ status: z.enum(QUOTE_STATES).optional(), customer_id: z.string().min(3).max(64).optional(), limit: z.number().int().min(1).max(100).optional(), cursor: z.string().max(300).optional() }).strict(),
  handler: async (ctx, i) => listQuotations(ctx.container, ctx.tenantId!, i as any),
})

defineCapability({
  name: "finance.quotations.get",
  title: "Quotation",
  description: "One quotation by its Sedra id (quo_...), with ERP's current number, status, lines, VAT lines and totals as decimal strings (live from ERP when it can be reached, else the last answer Core stored), what is still pending or failed, the linked order and invoice once converted, and which PDF languages Core stores. Beta. Answers available:false with reason erp_not_active or erp_capability_missing where that applies.",
  action: "read", scope: "reports:read", ...quoteRead, tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ id: Id }).strict(),
  handler: async (ctx, i) => getQuotation(ctx.container, ctx.tenantId!, i.id),
})

defineCapability({
  name: "finance.quotations.pdf",
  title: "Quotation PDF link",
  description: "Where a signed-in, authorized person downloads the merchant-branded PDF (language en or ar) of a SENT quotation, and whether Core already stores it (with its SHA-256 and size). Read-only: it never issues a document; the first download in the Sedra app asks ERP to issue it once and Core keeps the copy. The link is private (needs the person's session), never a public URL, and no file contents are returned. Beta.",
  action: "read", scope: "reports:read", ...quoteRead, tenantScoped: true,
  input: z.object({ id: Id }).strict(),
  handler: async (ctx, i) => quotationPdfLink(ctx.container, ctx.tenantId!, i.id, base(ctx)),
})
