import { z } from "zod"
import { assessPaidSession, completePaidSession } from "../paid-session"
import { defineCapability } from "../registry"
import { listAccounts, merchantPaymentSummary } from "../merchant-payments"
import { billingOverview } from "../billing"

/**
 * Read-only payment and billing tools for the Agent API and MCP. Connecting gateways and entering
 * credentials is deliberately NOT available to AI assistants: it happens only in the Sedra app by an owner,
 * and secrets are never returned by any tool.
 */
const period = z.object({ from: z.iso.datetime().optional(), to: z.iso.datetime().optional() }).strict()
const range = (i: { from?: string; to?: string }, days: number) => {
  const to = i.to ? new Date(i.to) : new Date()
  return { from: i.from ? new Date(i.from) : new Date(to.getTime() - days * 864e5), to }
}

defineCapability({
  name: "payments.accounts.list", returnsUntrustedContent: true, title: "List payment gateway accounts",
  description: "The business's connected payment gateways with mode (sandbox/live), status and which credential fields are set. Credential values are never returned.",
  action: "read", scope: "orders:read", minRole: "manager", tenantScoped: true, input: z.object({}).strict(),
  handler: async (ctx) => ({ accounts: (await listAccounts(ctx.container, ctx.tenantId!)).map(({ config: _c, ...a }) => a) }),
})

defineCapability({
  name: "payments.summary", returnsUntrustedContent: true, title: "Payments received",
  description: "Customer payments this business received in a period, by currency and provider (authorized, captured, refunded, net). Merchant money, not Sedra revenue; sandbox payments are test data. Default: last 30 days.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, input: period,
  handler: async (ctx, i) => merchantPaymentSummary(ctx.container, ctx.tenantId!, range(i, 30)),
})

defineCapability({
  name: "billing.get", title: "Sedra subscription",
  description: "The business's Sedra plan, price, subscription status and recent Sedra invoices. Separate from customer payments.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, input: z.object({}).strict(),
  handler: async (ctx) => billingOverview(ctx.container, ctx.tenantId!),
})

defineCapability({
  name: "payments.paid_session.complete",
  title: "Complete the order for a captured payment (approval required)",
  description: "For a payment the provider captured whose cart never became an order (listed in finance.reconciliation as paid_without_order). Re-reads the provider (amount, currency, reference, tenant), rechecks stock and that the cart still equals what was paid, then places the order exactly once through the normal cart completion. Never charges or refunds, and never changes prices, tax or quantities. If stock is gone or the details cannot be validated nothing is ordered: the item stays in reconciliation as reconciliation_required with a reason (provider_unconfirmed, amount_mismatch, currency_mismatch, cart_changed, stock_unavailable, completion_refused) in English and Arabic, and is visible in operations.failed. A repeat returns the same order. AI assistants can only PROPOSE it; a person with the permission approves it in the Sedra app.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "payments.complete_paid_session", tenantScoped: true, humanApproval: true,
  input: z.object({ session_id: z.string().min(3).max(64) }).strict(),
  preview: async (ctx, i) => {
    const a = await assessPaidSession(ctx.container, ctx.tenantId!, i.session_id)
    if (a.state === "already_completed") return { will_complete: false, already_completed: true, order_id: a.order_id }
    if (a.state === "blocked") return { will_complete: false, reconciliation_required: { reason: a.reason, message: a.message, details: a.details } }
    return { will_complete: true, amount: a.amount, currency_code: a.currency_code, cart_id: a.cart_id }
  },
  handler: async (ctx, i) => completePaidSession(ctx.container, ctx.tenantId!, i.session_id, ctx.actor),
})
