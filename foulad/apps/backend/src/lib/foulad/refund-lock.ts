import crypto from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"

/**
 * One per-payment refund lock for every path that refunds money (orders.refund, offline refund records, offline
 * payment reversals). Medusa takes its own `FOR UPDATE` on the payment row only inside the refund workflow, after the
 * captured-versus-refunded check has read, so the check and the refund must run as one unit: a transaction-scoped
 * advisory lock `sedra:refund:<payment id>` is held on its own connection until the refund has committed.
 *
 * Bounded on purpose. The production pool is small (DB_POOL_MAX, default 5, floor 4) and a holder keeps one connection while the
 * refund workflow needs another, so:
 *   - the wait for the lock is capped (`lock_timeout`, default 4 s) and ends in a retryable 409 `refund_in_progress`;
 *   - at most `pool - 3` holders run at once in a process (2 on the default pool), so lock holders can never use every
 *     connection and starve the workflows they wait for; waiting for a holder slot counts against the same time cap;
 * A second lock needed by code that already runs inside a hold (an order key held by the caller, the payment key needed by the capture guard)
 * is taken on the hold's own transaction (order-credit-lock.ts), so nesting never uses a second slot or connection, at any pool size.
 * `refund_in_progress` is emitted only from these lock-acquisition paths (slot wait, advisory lock wait), where nothing
 * was refunded and a retry is safe. Anything thrown from inside `fn` (including a 55P03 from Medusa's own `lock_timeout`
 * or from a write after the refund committed) is rethrown untouched: the outcome is uncertain, so it must not be
 * retryable.
 */
export const REFUND_LOCK_WAIT_MS = 4000

/** Floor of the pool (medusa-config.ts applies the same floor): below 4 even one holder plus the refund workflow could starve. */
export const MIN_DB_POOL = 4
const poolMax = () => Math.max(MIN_DB_POOL, Number(process.env.DB_POOL_MAX) || 5)
const maxHolders = () => Math.max(1, poolMax() - 3)

let active = 0
const waiters: Array<() => void> = []
const slot = (ms: number): Promise<boolean> => {
  if (active < maxHolders()) { active += 1; return Promise.resolve(true) }
  return new Promise((resolve) => {
    const timer = setTimeout(() => { const i = waiters.indexOf(grant); if (i >= 0) waiters.splice(i, 1); resolve(false) }, ms)
    const grant = () => { clearTimeout(timer); active += 1; resolve(true) }
    waiters.push(grant)
  })
}
const release = () => { active -= 1; waiters.shift()?.() }

export const refundInProgress = () =>
  new FouladError("conflict", "Another refund of this payment is in progress. Try again in a moment", { reason: "refund_in_progress", retryable: true })

/** Postgres lock_timeout (55P03), also when a workflow wrapped it. */
export function isLockTimeout(e: any, depth = 0): boolean {
  if (!e || depth > 4) return false
  if (e.code === "55P03" || /lock timeout|could not obtain lock/i.test(String(e.message ?? ""))) return true
  return isLockTimeout(e.cause ?? e.original ?? e.error, depth + 1)
}

/** Postgres deadlock victim (40P01), also when a workflow wrapped it: retryable, nothing was written by the aborted statement. */
export function isDeadlock(e: any, depth = 0): boolean {
  if (!e || depth > 4) return false
  if (e.code === "40P01") return true
  return isDeadlock(e.cause ?? e.original ?? e.error, depth + 1)
}

/** The advisory key of a payment (or of a reservation, which has no payment row: `booking:<id>`). */
export const refundLockKey = (paymentIdOrTarget: string) => `sedra:refund:${paymentIdOrTarget}`

/**
 * Lock order for a reservation that may hold both a gateway payment and offline records (a gateway deposit plus cash for
 * the rest: both write the booking's `paid_amount`): ALWAYS the booking key first, then the payment key. Every other path
 * takes at most one of the two (offline refunds and reversals of a reservation: the booking key only; order refunds: the
 * payment key only; a payment of an order is never a reservation's payment), so with one fixed order no cycle can form.
 * All keys are taken inside one transaction on one connection and one holder slot, so a second lock never needs a second slot.
 */
export const bookingRefundKeys = (bookingId: string, paymentId?: string | null) =>
  paymentId ? [refundLockKey(`booking:${bookingId}`), refundLockKey(paymentId)] : [refundLockKey(`booking:${bookingId}`)]

/** Sum of refund or capture amounts; a refund whose idempotency key is `excludeKey` is left out (it is the refund being replayed, already counted once). */
export function sumAmounts(xs: any[] | undefined, excludeKey?: string | null): number {
  return (xs ?? []).reduce((t: number, x: any) => (excludeKey && x?.idempotency_key === excludeKey ? t : t + Number(x?.amount ?? 0)), 0)
}

/** Picks the refund created by `key` (a replay returns the earlier one); falls back to the newest refund. */
export function refundOfKey(refunds: any[] | undefined, key: string): any {
  const list = (refunds ?? []).slice().sort((x: any, y: any) => +new Date(y.created_at) - +new Date(x.created_at))
  return list.find((r: any) => r?.idempotency_key === key) ?? list[0]
}

/**
 * Server-side key for Medusa's refund (never a caller input). Medusa forwards it to the provider and stores it on the refund:
 * the same key + same amount replays the refund (nothing new is sent, nothing new is recorded), a different amount is
 * refused (INVALID_DATA), a fresh pending attempt answers CONFLICT, and a failed or stale pending attempt is resumed with the
 * same key so the provider cannot refund twice. An approved execution always has `approval:<approval id>`.
 */
export function orderRefundKey(ctx: { approvedExecution?: { approvalId: string } | null; idempotencyKey?: string | null; requestId?: string | null }, paymentId: string): string {
  if (ctx.approvedExecution?.approvalId) return `approval:${ctx.approvedExecution.approvalId}:${paymentId}`
  return `refund:${ctx.idempotencyKey ?? ctx.requestId ?? crypto.randomUUID()}:${paymentId}`
}

/**
 * Runs `fn` while holding the refund lock `key`. `fn` re-reads totals, checks them and refunds; it must not be started
 * before the lock is held. Throws 409 `refund_in_progress` only when the lock is not obtained in time; errors from `fn` pass through unchanged.
 */
export async function withRefundLock<T>(container: any, key: string | string[], fn: (trx?: any) => Promise<T>, waitMs = REFUND_LOCK_WAIT_MS): Promise<T> {
  const keys = Array.isArray(key) ? key : [key]
  const started = Date.now()
  if (!(await slot(waitMs))) throw refundInProgress()
  try {
    const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    return await pg.transaction(async (trx: any) => {
      const left = Math.max(1, waitMs - (Date.now() - started))
      // This transaction does nothing but hold the lock while `fn` works on other connections, so to Postgres it is idle for as long as `fn`
      // runs. A server-side `idle_in_transaction_session_timeout` would end it and release the lock in the middle of the protected work: it is
      // switched off for this transaction only. A process that dies still releases the lock (its connection closes).
      await trx.raw("select set_config('idle_in_transaction_session_timeout', '0', true)")
      await trx.raw("select set_config('lock_timeout', ?, true)", [`${left}ms`])
      try {
        for (const k of keys) await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [k])
      } catch (e: any) {
        if (isLockTimeout(e)) throw refundInProgress()
        throw e
      }
      // Errors from `fn` are never mapped: after the refund moved money a later lock timeout (55P03) is uncertain, not
      // retryable, so it must surface as-is and never as `refund_in_progress`.
      // `fn` receives the holding transaction so a nested lock request of the same chain can take its further keys on it
      // (order-credit-lock.ts) instead of a second holder slot and connection.
      return await fn(trx)
    })
  } finally {
    release()
  }
}
