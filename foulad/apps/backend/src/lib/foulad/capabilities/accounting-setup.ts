import { z } from "zod"
import { defineCapability } from "../registry"
import { setAccountingSetup } from "../accounting-setup"
import { captureOpeningBalances, openingBalancesOf, OpeningSetInput } from "../accounting-setup-opening"
import { actorFrom } from "../erp/outbox"

/**
 * Accounting setup writes and reads (docs/contracts/accounting-setup-readiness.md). The readiness itself is the additive
 * `readiness` key of accounting.setup_status. Writes are OFF by default (SEDRA_ACCOUNTING_SETUP_WRITES; 409
 * accounting_setup_writes_disabled), a person approves them (assistants can only propose), and none changes an activation gate.
 */
defineCapability({
  name: "accounting.setup_configure",
  title: "Set the financial year and books start",
  description: "Sets the business's financial year start (fiscal_year_start as MM-DD, such as 01-01 or 07-01) and the date its books start (books_start_date, YYYY-MM-DD, not in the future). Both are refused with 409 accounting_setup_locked once accounting facts exist for the business or its ledger started provisioning; repeating the stored value is accepted. The financial year reaches the ledger with its first profile. The books start date is applied to an existing ledger that has not started and only when it is not earlier than that ledger's current start; otherwise it stays a request and is NOT applied when the ledger is later created by its first accounting fact (readiness.books_start.source and applied_to_ledger say which). Off unless the platform enables accounting setup writes (409 accounting_setup_writes_disabled). Changes no activation gate. AI assistants can only PROPOSE it; a person approves it in the Sedra app. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "banking.manage", tenantScoped: true, humanApproval: true, feature: "erp_sync",
  input: z.object({ fiscal_year_start: z.string().max(5).optional(), books_start_date: z.string().max(10).optional() }).strict(),
  preview: async (ctx, i) => setAccountingSetup(ctx.container, ctx.tenantId!, i, { dry_run: true }),
  handler: async (ctx, i) => setAccountingSetup(ctx.container, ctx.tenantId!, i),
})

defineCapability({
  name: "accounting.opening_balances.capture",
  title: "Capture opening balances",
  description: "Captures the balances the books start with, as one balanced set dated as_of: lines of kind receivable, payable, bank, cash, inventory, fixed_asset, customer_advance, supplier_advance or opening_equity (which states its own side), each with a reference, an amount as an exact decimal string with 3 decimals (BHD, for example 125.500) and, for a receivable, an optional order_id (for a payable, supplier_id with the bill number as the reference, plus optional supplier_name and due_date). Debits (receivable, bank, cash, inventory, fixed_asset, supplier_advance) must equal credits (payable, customer_advance); an unbalanced set is 422 opening_balances_unbalanced with the difference and the equity line that would balance it. Lines are identified by kind, reference and date, so repeating a set changes nothing and the same key with another amount is 409 opening_balance_conflict. Core keeps the record, and the set is written whole or not at all. A receivable that carries an order_id is sent to the ledger as opening.receivable (send_receivables=true); a payable with a supplier_id as opening.payable and all bank and cash lines together as one opening.balance (send_ledger_balances=true); both need an active ledger and started books. Every other line is held with held_reason erp_event_not_available, erp_requires_order_reference or erp_requires_supplier_reference: nothing is sent for it. Off unless the platform enables accounting setup writes. AI assistants can only PROPOSE it; a person approves it in the Sedra app. Beta.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "banking.manage", tenantScoped: true, humanApproval: true, feature: "erp_sync",
  input: OpeningSetInput,
  preview: async (ctx, i) => captureOpeningBalances(ctx.container, ctx.tenantId!, i, actorFrom(`${ctx.actor.type}:${ctx.actor.id}`, ctx.requestId) as any, { dry_run: true }),
  handler: async (ctx, i) => captureOpeningBalances(ctx.container, ctx.tenantId!, i, { ...actorFrom(`${ctx.actor.type}:${ctx.actor.id}`, ctx.requestId), id: ctx.actor.id } as any),
})

defineCapability({
  name: "accounting.opening_balances.list",
  title: "Opening balances",
  description: "Lists the opening balances captured for the business (kind, side, reference, date, amount as a decimal string, order_id, status captured, held or sent, and held_reason) with a summary: counts, debit and credit totals, whether they balance and the state (not_started, captured, sent). Read-only; the business's own entries.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, feature: "erp_sync", returnsUntrustedContent: true,
  input: z.object({}).strict(),
  handler: async (ctx) => openingBalancesOf(ctx.container, ctx.tenantId!),
})
