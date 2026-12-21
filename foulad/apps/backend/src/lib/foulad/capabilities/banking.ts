import { z } from "zod"
import { defineCapability } from "../registry"
import { previewPurchasing, recordPurchasing } from "../erp/purchasing"
import { importOpeningReceivables } from "../erp/opening"
import { actorFrom } from "../erp/outbox"

/**
 * Departments, bank accounts, bank statements and VAT period close, through the ERP outbox (docs/contracts/accounting-setup.md,
 * "Banking, departments and VAT"). Same shape as purchasing: Core validates with the mirror of ERP's event contract (422),
 * checks the ERP binding (409 erp_not_active) and enqueues ONE event; ERP is the system of record. AI assistants can only
 * PROPOSE these; a person approves them. Beta. Money is decimal strings (BHD, 3 decimals).
 */
const Money = z.union([z.string().max(32), z.number()])
const Code = z.string().min(1).max(30)
const Text = z.string().min(1).max(140)
const Dt = z.string().max(10)

defineCapability({
  name: "finance.departments.upsert",
  title: "Create a department",
  description: "Creates a department in the business's accounting ledger: code (1 to 30 letters, digits, dot, dash or underscore; immutable), name_en and an optional parent_code (a department recorded earlier; the parent becomes a group). Recording a code that exists is a no-op in accounting (names are not changed afterwards). Needs an active accounting (ERP) connection: 409 erp_not_active otherwise; input accounting would refuse is 422. AI assistants can only PROPOSE it; a person approves it in the Sedra app. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "departments.manage", tenantScoped: true, humanApproval: true,
  input: z.object({ code: Code, name_en: Text, parent_code: Code.optional() }).strict(),
  preview: async (ctx, i) => previewPurchasing(ctx, "department.upserted", i),
  handler: async (ctx, i) => recordPurchasing(ctx, "department.upserted", i),
})

defineCapability({
  name: "finance.bank_accounts.upsert",
  title: "Add a bank account",
  description: "Adds a bank account to the business's accounting ledger: code (1 to 30 characters, immutable), account_name, bank_name and optional iban, account_number and is_default. Needs an active accounting (ERP) connection: 409 erp_not_active otherwise; 422 for input accounting would refuse. A bank account code that exists is not changed. Bank statements (finance.bank_statements.import) are imported against its code. AI assistants can only PROPOSE it; a person approves it in the Sedra app. Beta.",
  planFeature: "banking", action: "write", scope: "orders:write", minRole: "viewer", permission: "banking.manage", tenantScoped: true, humanApproval: true,
  input: z.object({ code: Code, account_name: Text, bank_name: Text, iban: z.string().max(40).optional(), account_number: z.string().max(40).optional(), is_default: z.boolean().optional() }).strict(),
  preview: async (ctx, i) => previewPurchasing(ctx, "bank_account.upserted", i),
  handler: async (ctx, i) => recordPurchasing(ctx, "bank_account.upserted", i),
})

defineCapability({
  name: "finance.bank_statements.import",
  title: "Import a bank statement",
  description: "Imports 1 to 500 statement lines for a bank account recorded with finance.bank_accounts.upsert: bank_account_code and lines of { date (YYYY-MM-DD), description?, reference?, and exactly one of deposit or withdrawal (decimal string greater than zero, BHD 3 decimals) }. Each line becomes an unreconciled bank transaction in accounting; matching a line to a ledger entry stays with finance.bank.clear. Importing exactly the same lines again for the same account is refused with 409 duplicate_statement. Unknown account code is 404 bank_account_not_found. Needs an active accounting (ERP) connection (409 erp_not_active otherwise). AI assistants can only PROPOSE it; a person approves it in the Sedra app. Beta.",
  planFeature: "banking", action: "write", scope: "orders:write", minRole: "viewer", permission: "banking.manage", tenantScoped: true, humanApproval: true,
  input: z.object({
    bank_account_code: Code,
    lines: z.array(z.object({ date: Dt, description: z.string().max(140).optional(), reference: z.string().max(140).optional(), deposit: Money.optional(), withdrawal: Money.optional() }).strict()).min(1).max(500),
  }).strict(),
  preview: async (ctx, i) => previewPurchasing(ctx, "bank.statement_imported", i),
  handler: async (ctx, i) => recordPurchasing(ctx, "bank.statement_imported", i),
})

defineCapability({
  name: "finance.vat.close_period",
  title: "Close a filed VAT period",
  description: "Records that a VAT return was filed and closes the accounting period: period_start and period_end (YYYY-MM-DD, end not before start) and the return_reference of the filing. Afterwards accounting refuses any posting dated inside the period, so later events dated in it fail with a reason code; check the VAT report (finance.erp_report) first. Overlapping a period already marked as filed is 409 period_overlap. Sedra does not submit to the tax authority. Needs an active accounting (ERP) connection (409 erp_not_active otherwise). AI assistants can only PROPOSE it; a person approves it in the Sedra app. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "vat.manage", tenantScoped: true, humanApproval: true,
  input: z.object({ period_start: Dt, period_end: Dt, return_reference: z.string().min(1).max(64) }).strict(),
  preview: async (ctx, i) => previewPurchasing(ctx, "vat.period_closed", i),
  handler: async (ctx, i) => recordPurchasing(ctx, "vat.period_closed", i),
})

defineCapability({
  name: "finance.vat.record_payment",
  title: "Record a VAT payment or refund",
  description: "Records the money paid to the tax authority for a VAT return filed with finance.vat.close_period (direction pay), or received from it (direction refund): date (after period_end), amount (BHD, up to 3 decimals), period_start, period_end and the return_reference of that filing, optional paid_from (bank or cash, default bank) and a payment reference. The period and reference must match a filed return exactly, else 422 vat_period_not_filed. Accounting posts one journal against the VAT output account; if the business's VAT registration for the period is not recorded, accounting holds the posting (visible in accounting.sync_status) until the registration is recorded, it is never guessed. Sedra does not pay or submit anything: this only records a payment already made. Off unless the platform enables it (SEDRA_ERP_VAT_PAYMENT_EMITTER): refused with 409 vat_payment_disabled, in preview too. Needs an active accounting (ERP) connection (409 erp_not_active otherwise). AI assistants can only PROPOSE it; a person approves it in the Sedra app. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "vat.manage", tenantScoped: true, humanApproval: true,
  input: z.object({ date: Dt, direction: z.enum(["pay", "refund"]), amount: Money, period_start: Dt, period_end: Dt, return_reference: z.string().min(1).max(64), paid_from: z.enum(["bank", "cash"]).optional(), reference: z.string().min(1).max(140).optional() }).strict(),
  preview: async (ctx, i) => previewPurchasing(ctx, "vat.payment_recorded", i),
  handler: async (ctx, i) => recordPurchasing(ctx, "vat.payment_recorded", i),
})

defineCapability({
  name: "finance.opening_receivables.import",
  title: "Import opening receivables",
  description: "Sends the accounting ledger the amounts customers still owed on orders placed before the books started: for each such order, the order total less what was paid (net of refunds) before the books start; settled, cancelled and non-BHD orders send nothing. Later payments are allocated against it by accounting. dry_run=true lists exactly what would be sent (order, amount) and changes nothing. Optional order_ids narrows it; at most 200 orders a call (has_more tells you to call again). One event per order, so repeating is safe. Needs an active accounting (ERP) connection (409 erp_not_active) and started books (409 books_not_started). AI assistants can only PROPOSE it; a person approves it in the Sedra app. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "banking.manage", tenantScoped: true, humanApproval: true,
  input: z.object({ dry_run: z.boolean().optional(), order_ids: z.array(z.string().min(8).max(96)).max(200).optional(), limit: z.number().int().min(1).max(200).optional() }).strict(),
  preview: async (ctx, i) => importOpeningReceivables(ctx.container, ctx.tenantId!, actorFrom(`${ctx.actor.type}:${ctx.actor.id}`, ctx.requestId), { ...i, dry_run: true }),
  handler: async (ctx, i) => importOpeningReceivables(ctx.container, ctx.tenantId!, actorFrom(`${ctx.actor.type}:${ctx.actor.id}`, ctx.requestId), i),
})

const AssetCategory = z.enum(["equipment", "furniture", "vehicle", "it", "other"])
const BudgetCategory = z.enum(["rent", "utilities", "salaries", "marketing", "supplies", "bank_fees", "other"])

defineCapability({
  name: "finance.cost_centers.upsert",
  title: "Create a cost center",
  description: "Creates a cost center in the business's accounting ledger (budgets and assets can be assigned to one): code (1 to 30 characters, immutable), name_en (up to 100 characters) and an optional parent_code (a cost center recorded earlier). Needs an active accounting (ERP) connection: 409 erp_not_active otherwise. Beta; proposals only for assistants.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "departments.manage", tenantScoped: true, humanApproval: true,
  input: z.object({ code: Code, name_en: z.string().min(1).max(100), parent_code: Code.optional() }).strict(),
  preview: async (ctx, i) => previewPurchasing(ctx, "cost_center.upserted", i),
  handler: async (ctx, i) => recordPurchasing(ctx, "cost_center.upserted", i),
})

defineCapability({
  name: "finance.assets.acquire",
  title: "Record a fixed asset",
  description: "Records a fixed asset bought on a date: name, category (equipment, furniture, vehicle, it, other), cost (BHD, up to 3 decimals), optional salvage_value below the cost, useful_life_months (3 to 600, straight-line depreciation), paid_from (bank or cash, default bank) and an optional cost_center code recorded earlier. Accounting creates the asset and its depreciation schedule. A date inside a filed VAT period is held, not sent. Needs an active accounting (ERP) connection. Beta; proposals only for assistants.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "assets.manage", tenantScoped: true, humanApproval: true,
  input: z.object({ date: Dt, name: Text, category: AssetCategory, cost: Money, salvage_value: Money.optional(), useful_life_months: z.number().int().min(3).max(600), paid_from: z.enum(["bank", "cash"]).optional(), cost_center: Code.optional() }).strict(),
  preview: async (ctx, i) => previewPurchasing(ctx, "asset.acquired", i),
  handler: async (ctx, i) => recordPurchasing(ctx, "asset.acquired", i),
})

defineCapability({
  name: "finance.budgets.set",
  title: "Set a yearly budget",
  description: "Sets the yearly budget for an expense category (rent, utilities, salaries, marketing, supplies, bank_fees, other): year (2000 to 2100), amount (BHD, up to 3 decimals) and an optional cost_center code recorded earlier. Accounting is the system of record. Needs an active accounting (ERP) connection. Beta; proposals only for assistants.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "budgets.manage", tenantScoped: true, humanApproval: true,
  input: z.object({ category: BudgetCategory, year: z.number().int().min(2000).max(2100), amount: Money, cost_center: Code.optional() }).strict(),
  preview: async (ctx, i) => previewPurchasing(ctx, "budget.set", i),
  handler: async (ctx, i) => recordPurchasing(ctx, "budget.set", i),
})
