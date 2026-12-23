import { FouladError } from "./errors"

/**
 * Maps an unexpected error to a stable, retryable FouladError that carries only the error class (and code), never message text or
 * stack: the raw error of a person-facing flow can contain personal data (an email in a database error, a name in a validation
 * message), and sendError logs the raw message of every error that is not a FouladError.
 */
export function stableError(e: unknown, reason: string, message: string) {
  if (e instanceof FouladError) return e
  const x: any = e
  const cause = `${String(x?.name ?? "Error")}${x?.code ? `/${String(x.code)}` : ""}`.slice(0, 80)
  return new FouladError("conflict", message, { reason, retryable: true, cause })
}

/** Error class and code only, for a log line or a stored error code. */
export function errorClass(e: unknown) {
  const x: any = e
  return `${String(x?.name ?? "Error")}${x?.code ? `/${String(x.code)}` : ""}${x?.details?.reason ? `/${String(x.details.reason)}` : ""}`.slice(0, 120)
}
