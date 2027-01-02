import { z } from "zod"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { TENANT_MODULE } from "../../../modules/tenant"
import {
  EXPENSE_CATEGORY_IDS, EXPENSE_PAYMENT_METHOD_IDS, createExpense, deleteExpense, expenseSummary, getExpense, listExpenses,
  previewExpense, previewExpenseUpdate, updateExpense, writeResult,
} from "../expenses"
import { periodRange } from "./intelligence"

/**
 * Merchant expenses (finance.expenses.*). Writes are money records: people with the "expenses.record" permission
 * (default managers and owners) record them directly; AI assistants and integrations can only PROPOSE them (an
 * approval request that runs as the approving person, exactly like payments.record). Reads need manager role
 * (expenses include salaries); AI with that role reads them freely. A person with the permission but below manager
 * gets only { id, revision } back from writes. Vendor seats see and record only their own.
 */
const Category = z.enum(EXPENSE_CATEGORY_IDS as [string, ...string[]])
const Method = z.enum(EXPENSE_PAYMENT_METHOD_IDS as [string, ...string[]])
const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
const Attachment = z.object({ data_base64: z.string().min(8).max(2_900_000), filename: z.string().max(120).optional() }).strict()
// A JSON number or a decimal string ("12.345"); strings are parsed exactly and refused when they carry too many decimals.
const MoneyIn = z.union([z.number().positive().max(100_000_000), z.string().trim().min(1).max(40)])
const VatAmount = MoneyIn
const SupplierVat = z.string().trim().max(40)
const DocNo = z.string().trim().max(60)
const Id = z.string().min(3).max(64)
const iso = z.string().datetime({ offset: true })
const Period = z.enum(["today", "this_week", "this_month", "last_7_days", "last_30_days", "last_month", "this_year"])

defineCapability({
  name: "finance.expenses.create",
  title: "Record a business expense",
  description: "Records a business expense (inventory purchase, rent, salaries, utilities, marketing, delivery, fees, equipment or other) in the business currency with its date (YYYY-MM-DD, not in the future), payment method (cash, bank_transfer, card, other), optional supplier, description and receipt (PNG, JPEG or PDF, at most 2 MB). amount is the gross paid; a VAT-registered business may also send vat_amount (the VAT included in amount, less than amount; otherwise invalid_input/vat_not_registered), supplier_vat_number (15 digits) and document_number (the supplier's invoice number). VAT is allowed only when the business was VAT registered on the expense date (invalid_input/vat_not_registered_on_date otherwise); vat_recoverable (default true) says whether it is recoverable input VAT (not a cost) or a cost. Amounts are decimal strings with the currency's decimals (BHD 3, always 3 digits after the point). Expenses appear in finance.expenses.summary and as expenses_total, expenses_cost_total and net_before_tax in the sales report. AI assistants can only PROPOSE it: nothing is recorded until an authorized person approves it in the Sedra app (recorded under that person's name).",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "expenses.record", tenantScoped: true, vendorAware: true, humanApproval: true, planFeature: "expenses",
  input: z.object({
    date: DateStr,
    amount: MoneyIn,
    currency_code: z.string().length(3).optional(),
    category: Category,
    payment_method: Method,
    supplier: z.string().trim().max(120).optional(),
    description: z.string().trim().max(500).optional(),
    attachment: Attachment.optional(),
    vat_amount: VatAmount.optional(),
    supplier_vat_number: SupplierVat.optional(),
    document_number: DocNo.optional(),
    vat_recoverable: z.boolean().optional(),
  }).strict(),
  preview: async (ctx, i) => previewExpense(ctx, i as any),
  handler: async (ctx, i) => writeResult(ctx, await createExpense(ctx, i as any)),
})

defineCapability({
  name: "finance.expenses.update",
  title: "Correct a business expense",
  description: "Corrects a recorded expense (date, amount, category, payment method, supplier, description, vat_amount (null clears it), vat_recoverable, supplier_vat_number, document_number, or adds a receipt). An expense created from another record (source other than manual, for example a supplier bill) cannot be changed here (409 managed_by_source). Every change is kept in the expense history with the previous and new values and who made it. Send if_revision (the expense's revision) to refuse the change if someone else edited it meanwhile (409 revision_conflict). The approval preview shows the expense before and after (amount, VAT, recoverable flag, net and cost) and each changed field. AI assistants can only PROPOSE it; a person approves it in the Sedra app.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "expenses.record", tenantScoped: true, vendorAware: true, humanApproval: true,
  inputAliases: { correction_reason: "reason" },
  input: z.object({
    id: Id,
    if_revision: z.number().int().min(1).optional(),
    date: DateStr.optional(),
    amount: MoneyIn.optional(),
    currency_code: z.string().length(3).optional(),
    category: Category.optional(),
    payment_method: Method.optional(),
    supplier: z.string().trim().max(120).nullable().optional(),
    description: z.string().trim().max(500).nullable().optional(),
    attachment: Attachment.optional(),
    vat_amount: VatAmount.nullable().optional(),
    supplier_vat_number: SupplierVat.nullable().optional(),
    document_number: DocNo.nullable().optional(),
    vat_recoverable: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
  }).strict(),
  preview: async (ctx, i) => {
    const { id, ...patch } = i
    return previewExpenseUpdate(ctx, id, patch as any)
  },
  handler: async (ctx, i) => {
    const { id, ...patch } = i
    return writeResult(ctx, await updateExpense(ctx, id, patch as any))
  },
})

defineCapability({
  name: "finance.expenses.delete",
  title: "Delete a business expense",
  description: "Deletes an expense recorded by mistake. It is removed from lists and reports, but kept with its history (who deleted it, when and why). An expense with a source other than manual is deleted through its source record (409 managed_by_source). AI assistants can only PROPOSE it; a person approves it in the Sedra app.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "expenses.record", tenantScoped: true, vendorAware: true, humanApproval: true,
  inputAliases: { deletion_reason: "reason" },
  input: z.object({ id: Id, reason: z.string().trim().max(500).optional() }).strict(),
  preview: async (_ctx, i) => ({ will_delete: i.id, reason: i.reason ?? null }),
  handler: async (ctx, i) => writeResult(ctx, await deleteExpense(ctx, i.id, i.reason)),
})

defineCapability({
  name: "finance.expenses.list",
  title: "Business expenses",
  description: "Lists the business's expenses, newest date first, filtered by date range (from_date and to_date, YYYY-MM-DD, both inclusive), category and payment method, with totals per currency for the filter and paging (limit, cursor from next_cursor). Amounts are decimal strings in the business currency.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, vendorAware: true, returnsUntrustedContent: true,
  input: z.object({
    from_date: DateStr.optional(), to_date: DateStr.optional(), category: Category.optional(), payment_method: Method.optional(),
    limit: z.number().int().min(1).max(200).optional(), cursor: z.string().max(40).optional(), erp_corrections_cursor: z.string().max(200).optional(),
  }).strict(),
  handler: async (ctx, i) => listExpenses(ctx, i as any),
})

defineCapability({
  name: "finance.expenses.get",
  title: "Business expense",
  description: "One expense with its full history (created, each correction with previous and new values, receipt added, deleted) and who made each change. Deleted expenses can still be read here.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, vendorAware: true, returnsUntrustedContent: true,
  input: z.object({ id: Id }).strict(),
  handler: async (ctx, i) => getExpense(ctx, i.id),
})

defineCapability({
  name: "finance.expenses.summary",
  returnsUntrustedContent: true,
  title: "Expenses summary",
  description: "Expenses for a period per currency, by category, by payment method and as a time series (interval day, week or month), in the business timezone. For profit before tax use finance.sales_report: it adds expenses_total (gross), recoverable_vat_total, non_recoverable_vat_total, expenses_cost_total and net_before_tax (net sales minus the cost: gross expenses minus recoverable input VAT, same currency only). Currencies are never added together.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, vendorAware: true,
  input: z.object({
    period: Period.optional(), from: iso.optional(), to: iso.optional(), interval: z.enum(["day", "week", "month", "quarter", "year"]).optional(),
    timezone: z.string().max(60).optional(), category: Category.optional(),
  }).strict(),
  handler: async (ctx, i) => {
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    const tz = i.timezone ?? t.timezone ?? "Asia/Bahrain"
    try { new Intl.DateTimeFormat("en-US", { timeZone: tz }) } catch {
      throw new FouladError("invalid_input", "Unknown timezone (use an IANA name such as Asia/Bahrain)", { reason: "invalid_timezone" })
    }
    const r = periodRange(i.period, tz, i.from, i.to)
    return expenseSummary(ctx, { from: r.from, to: r.to, timezone: tz, interval: (i.interval ?? "month") as any, category: i.category as any, label: r.label })
  },
})
