import { Modules, PaymentWebhookEvents } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"

/**
 * A payment webhook that loses the order lock (the retryable 409 `refund_in_progress`, payment-webhook-lock.ts) is RE-EMITTED, not thrown.
 *
 * Why: the stock route answers the provider 200 before anything runs and enqueues the event with `attempts: 3` and no backoff. The Redis event
 * bus re-runs a failed subscriber immediately, so three losses to a long holder within seconds dropped the webhook for good (the provider
 * had its 200 and nothing sweeps failed jobs), and the in-memory event bus (no Redis) never retries at all.
 *
 * How: the subscriber re-emits the SAME `payment.webhook_received` event, same data, through the event bus with an increasing `delay`
 * (RETRY_DELAYS_MS: 15 s, 1 min, 5 min, 15 min, 1 h; at most 5 re-emits), and returns normally. The only addition is the envelope field
 * `sedra_lock_retry: { attempt }` next to `provider` and `payload` in the event data: the provider payload, raw body, headers and therefore
 * its signature are untouched, and the field is removed before the payment service sees the data. Only the route's own `emit` builds
 * the first event (it never sets the field); a malformed counter counts as the first delivery.
 * If the 6th delivery (the last re-emit) loses too, nothing more is scheduled: a structured error is logged and an audit row
 * (`payments.webhook.lock_lost`, status `failed`, so operations.failed shows it) is written, with ids only. The replay of an event is idempotent
 * (a gateway records a notification once, a captured payment is not captured twice), so a re-emit that races a redelivery by the provider is harmless.
 *
 * The in-memory event bus honours `delay` (a timer), so the re-emit works without Redis; the timer does not survive a process restart, and
 * the final record is then not written. The Redis bus keeps the delayed job in Redis.
 */
export const RETRY_FIELD = "sedra_lock_retry"
export const RETRY_DELAYS_MS: readonly number[] = [15_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]
export const MAX_REEMITS = RETRY_DELAYS_MS.length
/** `attempts` of the re-emitted job: kept as the route's, so a failure that is NOT a lock loss is still retried by the bus. */
export const REEMIT_BUS_ATTEMPTS = 3
export const LOCK_LOST_CAPABILITY = "payments.webhook.lock_lost"

/** Re-emits already done for this event (0 for the route's first delivery). */
export function attemptOf(data: any): number {
  const a = data?.[RETRY_FIELD]?.attempt
  return Number.isInteger(a) && a >= 0 && a <= MAX_REEMITS ? a : 0
}

/** The next re-emit, or null when the budget is spent. */
export function nextReemit(data: any): { attempt: number; delayMs: number } | null {
  const done = attemptOf(data)
  return done >= MAX_REEMITS ? null : { attempt: done + 1, delayMs: RETRY_DELAYS_MS[done] }
}

/** The event data as the payment service must see it: the envelope removed, nothing else changed. */
export function withoutEnvelope(data: any): any {
  if (!data || typeof data !== "object" || !(RETRY_FIELD in data)) return data
  const { [RETRY_FIELD]: _drop, ...rest } = data
  return rest
}

export const isLockLost = (e: any) => e?.details?.reason === "refund_in_progress"

export type LockLostDeps = { target?: (sessionId: string) => Promise<{ tenantId: string; orderId: string; paymentId: string | null } | null> }

/**
 * Called by the subscriber when processing lost the lock. Returns "reemitted" or "recorded"; throws (so the bus retries) only if the
 * re-emit or the final record itself could not be written.
 */
export async function onLockLost(container: any, data: any, sessionId: string | null, deps: LockLostDeps = {}): Promise<"reemitted" | "recorded"> {
  const logger = container.resolve("logger")
  const next = nextReemit(data)
  if (next) {
    // The data is re-emitted as received (raw body and headers untouched); only the counter is added.
    await container.resolve(Modules.EVENT_BUS).emit(
      { name: PaymentWebhookEvents.WebhookReceived, data: { ...data, [RETRY_FIELD]: { attempt: next.attempt } } },
      { delay: next.delayMs, attempts: REEMIT_BUS_ATTEMPTS },
    )
    logger.warn(`[payment-webhook] session ${sessionId ?? "?"} lost the order lock; re-emitted ${next.attempt}/${MAX_REEMITS} in ${next.delayMs / 1000}s`)
    return "reemitted"
  }
  const target = sessionId ? await (deps.target ? deps.target(sessionId) : defaultTarget(container, sessionId)).catch(() => null) : null
  const detail = { session_id: sessionId, order_id: target?.orderId ?? null, payment_id: target?.paymentId ?? null, provider: data?.provider ?? null, reemits: MAX_REEMITS, reason: "refund_in_progress" }
  // Ids and the reason only, never the payload, headers or credentials.
  logger.error(`[payment-webhook] LOCK_LOST_FINAL ${JSON.stringify(detail)}: the webhook lost the order lock after ${MAX_REEMITS} re-emits and was NOT applied; reconcile the payment manually`)
  await container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
    actor_type: "system", actor_id: "payment-webhook", tenant_id: target?.tenantId ?? null, capability: LOCK_LOST_CAPABILITY, action_class: "sensitive",
    status: "failed", channel: "webhook", error: "refund_in_progress", input_redacted: detail, result_summary: { applied: false, action_required: "reconcile_payment" }, duration_ms: 0,
  })
  return "recorded"
}

async function defaultTarget(container: any, sessionId: string) {
  const { resolveWebhookLock } = require("./payment-webhook-lock")
  return resolveWebhookLock(container, sessionId)
}
