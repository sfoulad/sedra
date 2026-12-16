import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"

/**
 * One per-payment refund lock for every path that refunds money (orders.refund, offline refund records, offline
 * payment reversals). Medusa takes its own `FOR UPDATE` on the payment row only inside the refund workflow, after the
 * captured-versus-refunded check has read, so the check and the refund must run as one unit: a transaction-scoped
 * advisory lock `sedra:refund:<payment id>` is held on its own connection until the refund has committed.
 *
 * Bounded on purpose. The production pool is small (DB_POOL_MAX, default 5) and a holder keeps one connection while the
 * refund workflow needs another, so:
 *   - the wait for the lock is capped (`lock_timeout`, default 4 s) and ends in a retryable 409 `refund_in_progress`;
 *   - at most `pool - 3` holders run at once in a process (2 on the default pool), so lock holders can never use every
 *     connection and starve the workflows they wait for; waiting for a holder slot counts against the same time cap;
 * `refund_in_progress` is emitted only from these lock-acquisition paths (slot wait, advisory lock wait), where nothing
 * was refunded and a retry is safe. Anything thrown from inside `fn` (including a 55P03 from Medusa's own `lock_timeout`
 * or from a write after the refund committed) is rethrown untouched: the outcome is uncertain, so it must not be
 * retryable.
 */
export const REFUND_LOCK_WAIT_MS = 4000

const poolMax = () => Math.max(1, Number(process.env.DB_POOL_MAX) || 5)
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

/** The advisory key of a payment (or of a reservation, which has no payment row: `booking:<id>`). */
export const refundLockKey = (paymentIdOrTarget: string) => `sedra:refund:${paymentIdOrTarget}`

/**
 * Runs `fn` while holding the refund lock `key`. `fn` re-reads totals, checks them and refunds; it must not be started
 * before the lock is held. Throws 409 `refund_in_progress` only when the lock is not obtained in time; errors from `fn` pass through unchanged.
 */
export async function withRefundLock<T>(container: any, key: string, fn: () => Promise<T>, waitMs = REFUND_LOCK_WAIT_MS): Promise<T> {
  const started = Date.now()
  if (!(await slot(waitMs))) throw refundInProgress()
  try {
    const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    return await pg.transaction(async (trx: any) => {
      const left = Math.max(1, waitMs - (Date.now() - started))
      await trx.raw("select set_config('lock_timeout', ?, true)", [`${left}ms`])
      try {
        await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [key])
      } catch (e: any) {
        if (isLockTimeout(e)) throw refundInProgress()
        throw e
      }
      // Errors from `fn` are never mapped: after the refund moved money a later lock timeout (55P03) is uncertain, not
      // retryable, so it must surface as-is and never as `refund_in_progress`.
      return await fn()
    })
  } finally {
    release()
  }
}
