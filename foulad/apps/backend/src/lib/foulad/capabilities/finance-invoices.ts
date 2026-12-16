import { z } from "zod"
import { defineCapability } from "../registry"
import { INVOICE_KINDS, INVOICE_STATUSES, getInvoice, invoiceDocumentLink, listInvoices } from "../erp/invoices"

/**
 * Sales invoices and credit notes from the business's ERP ledger (finance.invoices.*). Reads only: the ledger is the
 * system of record, Core lists what it sent and what the ledger published and shows the ledger's current state.
 * Businesses without an active ERP ledger get 200 with `{ available: false, reason: "erp_not_active" }`, never an error
 * and never a number. Beta. Managers and owners (reports:read); no feature flag, so the empty state is always served.
 */
const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
const Id = z.string().min(3).max(120)

defineCapability({
  name: "finance.invoices.list",
  title: "Invoices and credit notes",
  description: "Lists the business's sales invoices and credit notes from its accounting ledger (Beta), newest first, with the ledger's document name, status (pending, failed, issued, cancelled, draft, unknown), amount and outstanding as decimal strings. Filter by status, kind (invoice, credit_note) and date range (from_date, to_date, YYYY-MM-DD, inclusive); page with limit and cursor (next_cursor). Where the business has no active accounting ledger it answers available:false with reason erp_not_active. Values come only from the ledger or the stored ledger event; currencies are never added together.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({
    status: z.enum(INVOICE_STATUSES).optional(), kind: z.enum(INVOICE_KINDS).optional(), from_date: DateStr.optional(), to_date: DateStr.optional(),
    limit: z.number().int().min(1).max(100).optional(), cursor: z.string().max(200).optional(),
  }).strict(),
  handler: async (ctx, i) => listInvoices(ctx.container, ctx.tenantId!, i as any),
})

defineCapability({
  name: "finance.invoices.get",
  title: "Invoice or credit note",
  description: "One sales invoice or credit note by its Sedra id (from finance.invoices.list), with the ledger's current document name, status, amount, outstanding and which languages of its PDF Core has stored. Beta. Answers available:false with reason erp_not_active where the business has no active accounting ledger.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ id: Id }).strict(),
  handler: async (ctx, i) => getInvoice(ctx.container, ctx.tenantId!, i.id),
})

defineCapability({
  name: "finance.invoices.document_link",
  title: "Invoice PDF link",
  description: "Where a signed-in, authorized person downloads the merchant-branded PDF (language en or ar) of an issued invoice or credit note, and whether Core already stores it (with its SHA-256 and size). Read-only: it never issues a document; the first download in the Sedra app asks the ledger to issue it once and Core keeps the copy. The link is private (needs the person's session), never a public URL. Beta.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true,
  input: z.object({ id: Id, language: z.enum(["en", "ar"]).optional() }).strict(),
  handler: async (ctx, i) => invoiceDocumentLink(ctx.container, ctx.tenantId!, ctx.tenantId!, i.id, i.language ?? "en"),
})
