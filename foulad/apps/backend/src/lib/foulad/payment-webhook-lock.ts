import { AsyncLocalStorage } from "node:async_hooks"
import { ContainerRegistrationKeys, Modules, PaymentActions } from "@medusajs/framework/utils"
import { withOrderCreditLock } from "./order-credit-lock"
import { refundLockKey } from "./refund-lock"

/**
 * Inbound payment webhooks take the canonical financial locks (order-credit-lock.ts, #409) before they change financial state.
 *
 * How a webhook reaches Medusa (installed @medusajs/medusa, api/hooks/payment/[provider]/route.js and subscribers/payment-webhook.js):
 *   1. POST /hooks/payment/<provider> only ENQUEUES `payment.webhook_received` (delay 5 s, 3 attempts) and answers 200. Nothing is
 *      parsed or validated in the request.
 *   2. The stock subscriber `payment-webhook-handler` calls `paymentService.getWebhookActionAndData` (the provider validates the
 *      signature there), then runs `processPaymentWorkflow` (capture, authorize) with no order or payment lock.
 *
 * Sedra's subscriber (subscribers/payment-webhook-locked.ts) does the same two steps with the lock in between:
 *   a. the provider validates the signature (unchanged code); an invalid or unknown notification yields no session id and ends here:
 *      NO lock, nothing changed;
 *   b. the payment session is resolved to its payment, order and business (reads only);
 *   c. `processPaymentWorkflow` runs INSIDE `withOrderCreditLock(order key, then the payment key `sedra:refund:<payment id>`)`:
 *      the same helper, keys and order as orders.refund and the Medusa route middleware. A wait over 4 s throws the retryable
 *      409 `refund_in_progress`, nothing was changed; the subscriber catches it and RE-EMITS the event with a growing delay (payment-webhook-retry.ts);
 *   d. no payment/order yet (the first authorize, which creates the order from the cart) or an order of no business: no credit can
 *      exist, so the workflow runs as before, without a lock.
 *
 * The stock subscriber stays registered (it is the framework's) but gets NOTHING from Sedra's providers: they answer
 * `getWebhookActionAndData` only inside `asSedraWebhook(...)`, so the stock subscriber sees NOT_SUPPORTED and returns without
 * touching anything. Exactly one handler therefore changes state, and it is the locked one.
 */
const owned = new AsyncLocalStorage<true>()

/** True only inside Sedra's locked webhook subscriber. Providers refuse to produce an action anywhere else. */
export const isSedraWebhookCall = () => owned.getStore() === true
export const asSedraWebhook = <T>(fn: () => Promise<T>): Promise<T> => owned.run(true, fn)

/** Actions the stock subscriber ignores; so does Sedra's (same list as @medusajs/medusa subscribers/payment-webhook.js). */
const IGNORED = new Set<string>([
  PaymentActions.NOT_SUPPORTED, PaymentActions.CANCELED, PaymentActions.FAILED, PaymentActions.REQUIRES_MORE,
  PaymentActions.PENDING_AUTHORIZATION, PaymentActions.PENDING,
])

export type WebhookLockTarget = { tenantId: string; orderId: string; paymentId: string | null; extraKeys: string[] }

/**
 * Payment session -> payment collection -> order -> business. Reads only. Null when there is nothing to lock: the session or its
 * collection has no order yet (the cart is not completed), or the order belongs to no business (no Sedra credit path can act on it).
 */
export async function resolveWebhookLock(c: any, sessionId: string): Promise<WebhookLockTarget | null> {
  if (typeof sessionId !== "string" || !sessionId) return null
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const row = (
    await pg.raw(
      `select o.id as order_id, o.sales_channel_id, (select p.id from payment p where p.payment_session_id = ps.id and p.deleted_at is null limit 1) as payment_id
         from payment_session ps
         join order_payment_collection opc on opc.payment_collection_id = ps.payment_collection_id and opc.deleted_at is null
         join "order" o on o.id = opc.order_id and o.deleted_at is null
        where ps.id = ? and ps.deleted_at is null limit 1`,
      [sessionId],
    )
  ).rows?.[0]
  if (!row?.order_id || !row.sales_channel_id) return null
  const { TenantScope } = require("./scope") // loaded on use: the pure parts of this file are unit-tested without the module links
  const tenantId: string | null = await TenantScope.tenantOfSalesChannel(c, row.sales_channel_id)
  if (!tenantId) return null
  const paymentId: string | null = row.payment_id ?? null
  return { tenantId, orderId: row.order_id, paymentId, extraKeys: paymentId ? [refundLockKey(paymentId)] : [] }
}

export type WebhookDeps = {
  resolve?: typeof resolveWebhookLock
  lock?: typeof withOrderCreditLock
  runWorkflow?: (action: any) => Promise<unknown>
}

/**
 * The state-changing half of a webhook, after the provider has validated the signature. `processed` is the provider's answer.
 * Returns what happened (for tests and logs): "ignored" (nothing to do), "unlocked" (no order yet) or "locked".
 */
export async function processWebhookAction(c: any, processed: any, deps: WebhookDeps = {}): Promise<"ignored" | "unlocked" | "locked"> {
  const sessionId = processed?.data?.session_id
  // Same guards as the stock subscriber: without a session id the event cannot be tied to a payment session.
  if (!sessionId || !processed?.action || IGNORED.has(processed.action)) return "ignored"
  const run = deps.runWorkflow ?? (async (action: any) => {
    const { processPaymentWorkflowId } = require("@medusajs/medusa/core-flows")
    return c.resolve(Modules.WORKFLOW_ENGINE).run(processPaymentWorkflowId, { input: action })
  })
  const target = await (deps.resolve ?? resolveWebhookLock)(c, String(sessionId))
  if (!target) {
    await run(processed)
    return "unlocked"
  }
  await (deps.lock ?? withOrderCreditLock)(c, target.tenantId, target.orderId, () => run(processed), { extraKeys: target.extraKeys })
  return "locked"
}
