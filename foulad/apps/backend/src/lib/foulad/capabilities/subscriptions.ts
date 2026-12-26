import { z } from "zod"
import { FouladError } from "../errors"
import { defineCapability } from "../registry"
import { requestRefund } from "../subscriptions/refunds"
import { cancelSubscription, changeSubscription, changeTerms, previewChange, subscriptionView } from "../subscriptions/service"

/**
 * The business's own Sedra subscription (platform billing, docs/contracts/subscriptions.md). Reading is for owners and
 * managers. Choosing a package or cancelling is the owner's decision: people do it directly, AI assistants can only PROPOSE
 * it (an approval request the owner decides in the Sedra app, executed as that person). Nothing is charged while production
 * charging is off.
 */
const Plan = z.object({
  plan_code: z.string().regex(/^[a-z0-9-]{2,60}$/),
  cycle: z.enum(["monthly", "yearly"]),
  provider: z.enum(["tap", "apple", "sandbox", "manual"]).optional().describe("Default: tap when it is available, else sandbox. Real-money paths are refused while charging is not enabled."),
  payer: z.enum(["card", "benefit"]).optional().describe("tap: card (saved for renewals) or benefit (a pay link per invoice; BHD only)."),
  return_url: z.string().url().max(300).regex(/^https:\/\//, "https only").optional(),
}).strict()

defineCapability({
  name: "subscription.get", title: "Sedra subscription status",
  description: "The business's Sedra package, billing cycle and status (trialing, active, past_due, complimentary), trial end and trials used, grace end, cancel-at-period-end, any scheduled plan change, the saved payment method (kind, last four digits, auto_renew_supported) and an open invoice with its pay link. Also the billing providers available (Tap first). Sandbox: nothing is charged until Sedra enables subscription charging. Owners and managers.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, input: z.object({}).strict(),
  handler: async (ctx) => subscriptionView(ctx.container, ctx.tenantId!),
})

defineCapability({
  name: "subscription.change", title: "Choose a Sedra package",
  description: "Starts a trial of a package that offers one, or changes the business's package and billing cycle. An upgrade applies at once with a prorated charge for the rest of the period; a downgrade or a cycle change applies at the end of the paid period. Enterprise and contact-sales packages cannot be chosen here. Owner only. AI assistants can only PROPOSE it: the call creates an approval request and nothing changes until the owner approves it in the Sedra app. Nothing is charged while Sedra subscription charging is not enabled.",
  action: "write", scope: "payments:sensitive", minRole: "owner", tenantScoped: true, humanApproval: true,
  input: Plan,
  preview: async (ctx, i) => previewChange(ctx.container, ctx.tenantId!, i),
  approvalBinding: (ctx, i) => changeTerms(ctx.container, ctx.tenantId!, i),
  handler: async (ctx, i) => changeSubscription(ctx.container, ctx.tenantId!, i, { key: ctx.idempotencyKey ?? undefined }),
})

defineCapability({
  name: "subscription.cancel", title: "Cancel the Sedra subscription",
  description: "Cancels at the end of the paid period (or trial): access continues until then, then the business moves to the free Start package. Nothing is deleted. Owner only. AI assistants can only PROPOSE it: an approval request that the owner decides in the Sedra app.",
  action: "write", scope: "payments:sensitive", minRole: "owner", tenantScoped: true, humanApproval: true,
  input: z.object({}).strict(),
  preview: async () => ({ will_do: "cancel_at_period_end", deletes_nothing: true }),
  approvalBinding: async (ctx) => { const s = await subscriptionView(ctx.container, ctx.tenantId!); return { plan: s.plan.code, cycle: s.cycle, status: s.status, current_period_end: s.current_period_end } },
  handler: async (ctx) => cancelSubscription(ctx.container, ctx.tenantId!, { key: ctx.idempotencyKey ?? undefined }),
})

