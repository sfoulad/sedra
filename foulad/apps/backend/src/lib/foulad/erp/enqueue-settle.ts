import type { EnqueueResult } from "./outbox"

/** What a caller may see once `refused` has been handled: every other outcome carries the row. */
export type EnqueueSettled = Exclude<EnqueueResult, { status: "refused" }>
export type EnqueueRefused = Extract<EnqueueResult, { status: "refused" }>

/**
 * For a DETERMINISTIC emitter (the same business event always builds the same event id): a refusal means a row already stands under this id with
 * other content (a rebuilt event that differs, for example after an order was amended). The stored row stands, untouched; the refusal is logged
 * (ids and type only, never the payload) and the stored row is returned as the existing one, deliberately. A caller that takes a caller-supplied
 * idempotency key must NOT use this: it raises idempotency_conflict instead (see purchasing.ts, bank-allocation.ts, quotations.ts).
 * The switch is exhaustive: a new status makes this function stop compiling.
 */
export function settleDeterministic(c: any, r: EnqueueResult, where: string): EnqueueSettled {
  switch (r.status) {
    case "created":
    case "exists":
    case "skipped":
      return r
    case "refused": {
      try { c?.resolve?.("logger")?.warn?.(`[erp] ${where}: event ${r.existing?.event_id ?? "?"} (${r.existing?.type ?? "?"}) already stands with different content (${r.existing?.status ?? "?"}); the stored row is kept`) } catch { /* logging never changes the outcome */ }
      return { status: "exists", row: r.existing }
    }
    default: {
      const never: never = r
      return never
    }
  }
}
