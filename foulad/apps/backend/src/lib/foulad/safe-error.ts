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

/**
 * A log line for an UNEXPECTED server error that is useful to an operator and carries no message text: error class and code, the route
 * template (no query string, no body), the request id when the caller sent one, and up to 6 `file:line` stack frames (relative paths,
 * no function arguments, never the first stack line, which holds the message).
 */
export function diagnosticLine(e: unknown, req?: any) {
  const route = String(req?.route?.path ?? req?.baseUrl ?? "-").split(/[?#]/)[0].replace(/[^A-Za-z0-9/:._*-]/g, "").slice(0, 160)
  const rid = String(req?.headers?.["x-request-id"] ?? req?.headers?.["cf-ray"] ?? "-").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64) || "-"
  // ONLY real stack frames ("    at ..."): a message with line breaks can put any text (ending in :N:M) on its own line, and that is never logged.
  const st = String((e as any)?.stack ?? ""), msg = String((e as any)?.message ?? ""), at = msg ? st.indexOf(msg) : -1
  // The stack text AFTER the message itself (the message is never scanned, whatever its lines look like).
  const frames = (at >= 0 ? st.slice(at + msg.length) : st.split("\n").slice(1).join("\n")).split("\n").filter((l) => /^\s+at\s/.test(l)).map((l) => l.match(/\(?([^()\s]+?):(\d+):\d+\)?\s*$/)).filter(Boolean).slice(0, 6)
    .map((m: any) => `${String(m[1]).split("?")[0].replace(/^.*?\/(src|node_modules)\//, "$1/")}:${m[2]}`)
  return `[foulad] unexpected error: ${errorClass(e)} route=${route} request_id=${rid} frames=${frames.join(" < ") || "-"}`
}
