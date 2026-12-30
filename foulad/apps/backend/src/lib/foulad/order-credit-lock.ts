import { AsyncLocalStorage } from "node:async_hooks"
import { FouladError } from "./errors"
import { REFUND_LOCK_WAIT_MS, isLockTimeout, refundInProgress, withRefundLock } from "./refund-lock"

/**
 * One per-order financial lock for every path that CREDITS an order's invoice (refunds, offline refunds and reversals, external
 * refund records and confirmations, order cancellation, and the ERP credit events: payment.refunded, order.returned,
 * order.cancelled, with the release of held events). The cap of those paths is read from rows (captured and refunded totals,
 * stored credit events) and then written; without a shared lock two operations can each read the same totals, each pass the cap
 * and together exceed the invoice. With this lock the cap is re-read INSIDE the lock, so the second operation sees the first.
 *
 * Mechanism: a transaction-scoped Postgres advisory lock `pg_advisory_xact_lock(hashtextextended(key, 0))` with
 * key = `sedra:order-credit:<tenant id>:<order id>`: cross-process (every backend instance shares the database), released at commit
 * or rollback, so a crashed holder never leaves a lock behind. The tenant id is part of the key (one function, `orderCreditKey`,
 * builds it; callers pass the order's owning tenant): the same order id under another tenant is a different lock.
 *
 * Built on `withRefundLock` (refund-lock.ts): ONE dedicated connection and ONE holder slot per call, a bounded wait (default 4 s,
 * a retryable 409 `refund_in_progress` when the lock is not obtained in time; nothing was changed then), at most `pool - 3` holders
 * per process so holders never starve the workflows they wait for.
 *
 * Lock order (no deadlock): every key a call needs is taken in ONE call, in this fixed order: the order keys sorted by string, then
 * the extra keys (the per-payment refund key `sedra:refund:<payment id>`, or a booking key) in the order given. Order keys never
 * come after a payment or booking key, so two calls over opposite order pairs ([A, B] and [B, A]) take A then B both times.
 * Paths that hold only a payment or booking key (reservation refunds) never touch an order key.
 *
 * Nesting: a call that needs a key the chain does not hold, made inside a hold of this chain, takes the missing keys on the hold's OWN transaction (a
 * savepoint per request, one at a time): no second holder slot, no second connection, so a nested lock works at any pool size.
 *
 * Joining: a call made while the same async chain already holds a key (for example an emitter called inline by a lock holder)
 * does not take that key again (a second connection would wait for the first until the lock timeout). It runs inside the existing
 * hold. A call that needs a key the chain does not hold takes just that key.
 *
 * With a transaction (`on` is a knex transaction, not a container) the locks are taken on that transaction and released with it
 * (used by the release of held ERP events, which already runs in one transaction). The wait is then bounded by `lock_timeout` on
 * that transaction for the time of the lock statements only.
 *
 * Guarantee and limit: the lock serialises the check-and-write of the Sedra paths that use it, for one order. It does not cover
 * a credit made outside Sedra's code (Medusa's own admin routes, a provider portal): external refunds are recorded through
 * `external-refunds.ts`, which does take it. A non-DB step inside `fn` (a gateway refund call) keeps the lock and one connection
 * for its duration, as the payment refund lock always did; do not add new provider calls under it where they can be done first.
 */

/** The one place the key is built: tenant first, then order. */
export const orderCreditKey = (tenantId: string, orderId: string) => `sedra:order-credit:${tenantId}:${orderId}`

/** What the async chain already holds: the keys, and the transaction that holds them (so further keys are taken on it, not on a second connection). */
type Hold = { keys: Set<string>; trx?: any; queue: { tail: Promise<unknown> } }
const held = new AsyncLocalStorage<Hold>()

const isTrx = (on: any) => typeof on?.raw === "function" && typeof on?.resolve !== "function"

/** The keys of one call in the fixed lock order: order keys sorted and de-duplicated, then the extra keys as given (de-duplicated). */
export function orderCreditKeys(tenantId: string, orderIds: string | string[], extraKeys: string[] = []): string[] {
  if (!tenantId) throw new FouladError("internal", "The order credit lock needs the tenant id", { reason: "order_credit_lock_tenant_required" })
  const ids = [...new Set((Array.isArray(orderIds) ? orderIds : [orderIds]).filter((x) => typeof x === "string" && x))]
  const orders = ids.sort().map((id) => orderCreditKey(tenantId, id))
  return [...new Set([...orders, ...extraKeys])]
}

/**
 * Runs `fn` while holding the credit lock of every order in `orderIds` (plus `opts.extraKeys`). `fn` must re-read the totals it
 * checks and write what it checks before it returns; the lock is released after `fn` has returned and its writes are committed.
 * With no order id (an empty list) and no extra key it simply runs `fn`.
 */
export async function withOrderCreditLock<T>(
  on: any,
  tenantId: string,
  orderIds: string | string[],
  fn: () => Promise<T>,
  opts: { extraKeys?: string[]; waitMs?: number } = {},
): Promise<T> {
  const keys = orderCreditKeys(tenantId, orderIds, opts.extraKeys)
  if (!keys.length) return fn()
  const waitMs = opts.waitMs ?? REFUND_LOCK_WAIT_MS
  const hold = held.getStore()
  const current = hold?.keys ?? new Set<string>()
  const missing = keys.filter((k) => !current.has(k))
  if (!missing.length) return fn()
  const enter = (trx: any, queue = { tail: Promise.resolve() as Promise<unknown> }) => () => held.run({ keys: new Set([...current, ...missing]), trx, queue }, fn)
  if (!isTrx(on)) {
    // Nested request inside a hold of this chain: take the missing keys on the hold's own transaction (one slot, one connection, whatever the pool).
    if (hold?.trx) return takeOnHeld(hold, missing, waitMs).then(enter(hold.trx, hold.queue))
    return withRefundLock(on, missing, (trx: any) => enter(trx)(), waitMs)
  }
  // On the caller's transaction: lock in order, bounded by lock_timeout for these statements only.
  await lockOn(on, missing, waitMs)
  return enter(on)()
}

/** Takes `keys` in order on `trx`, bounded by `lock_timeout` for these statements only; maps a lock timeout to the retryable refusal. */
async function lockOn(on: any, keys: string[], waitMs: number): Promise<void> {
  const prev = (await on.raw("select current_setting('lock_timeout') as v")).rows?.[0]?.v ?? "0"
  await on.raw("select set_config('lock_timeout', ?, true)", [`${Math.max(1, waitMs)}ms`])
  try {
    for (const k of keys) await on.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [k])
  } catch (e: any) {
    if (isLockTimeout(e)) throw refundInProgress()
    throw e
  } finally {
    // After a failed statement the transaction is aborted and this raises too; the original error is the one that matters.
    try { await on.raw("select set_config('lock_timeout', ?, true)", [String(prev)]) } catch { /* aborted transaction */ }
  }
}

/**
 * Further keys on the transaction that already holds this chain's locks. Statements on one transaction run one at a time (a queue), and each
 * request runs in a savepoint: a lock timeout aborts only the savepoint, so the outer hold (and what it already did) stays usable and the
 * caller gets the retryable refusal. Locks taken in a savepoint that is released stay held until the outer transaction ends.
 */
function takeOnHeld(hold: Hold, keys: string[], waitMs: number): Promise<void> {
  const run = async () => {
    const sp = await hold.trx.transaction()
    try {
      await lockOn(sp, keys, waitMs)
      await sp.commit()
    } catch (e) {
      await sp.rollback().catch(() => undefined)
      throw e
    }
  }
  const next = hold.queue.tail.then(run, run)
  hold.queue.tail = next.catch(() => undefined)
  return next
}
