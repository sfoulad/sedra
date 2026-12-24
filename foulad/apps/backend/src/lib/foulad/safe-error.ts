import { FouladError } from "./errors"

/**
 * Maps an unexpected error to a stable, retryable FouladError that carries only the error class (and code), never message text or
 * stack: the raw error of a person-facing flow can contain personal data (an email in a database error, a name in a validation
 * message), and sendError logs the raw message of every error that is not a FouladError.
 */
export function stableError(e: unknown, reason: string, message: string) {
  if (e instanceof FouladError) return e
  const x: any = e
  const cause = `${part(() => x?.name) ?? "Error"}${part(() => x?.code) ? `/${part(() => x?.code)}` : ""}`.slice(0, 80)
  return new FouladError("conflict", message, { reason, retryable: true, cause })
}

// INVARIANT: class, code and reason come from code (error classes, driver codes, FouladError reasons), never from request input; the pattern
// only stops free text from being printed. A value that matches it is printed verbatim.
const SAFE_PART = /^[A-Za-z0-9_.:-]{1,64}$/
/** One class/code/reason part of a log line: only a short identifier-like string, else "[redacted]" (a code or reason can carry text). */
const part = (get: () => unknown): string | null => {
  try {
    const v = get()
    if (v === undefined || v === null || v === "" || v === 0) return null
    const t = typeof v === "string" || typeof v === "number" ? String(v) : null
    return t !== null && SAFE_PART.test(t) ? t : "[redacted]"
  } catch { return "[redacted]" }
}

/** Error class and code only, for a log line or a stored error code. Never throws. */
export function errorClass(e: unknown) {
  const x: any = e
  const name = part(() => x?.name) ?? "Error"
  const code = part(() => x?.code)
  const reason = part(() => x?.details?.reason)
  return `${name}${code ? `/${code}` : ""}${reason ? `/${reason}` : ""}`.slice(0, 120)
}

const MAX_STACK = 20_000
const MAX_LINE = 400

/**
 * A log line for an UNEXPECTED server error that is useful to an operator and carries no message text: error class and code, the route
 * template (no query string, no body), the request id when the caller sent one, and up to 6 `file:line` stack frames taken only from the
 * stack text AFTER the message and only from lines that start with "at". Never throws and never scans more than a bounded amount of text.
 */
export function diagnosticLine(e: unknown, req?: any) {
  try {
    const route = String(req?.route?.path ?? req?.baseUrl ?? "-").slice(0, 400).split(/[?#]/)[0].replace(/[^A-Za-z0-9/:._*-]/g, "").slice(0, 160) || "-"
    const rid = String(req?.headers?.["x-request-id"] ?? req?.headers?.["cf-ray"] ?? "-").slice(0, 200).replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64) || "-"
    let frames: string[] = []
    try {
      const rawStack = (e as any)?.stack
      const rawMsg = (e as any)?.message
      const st = typeof rawStack === "string" ? rawStack.slice(0, MAX_STACK) : ""
      const msg = typeof rawMsg === "string" ? rawMsg.slice(0, MAX_STACK) : ""
      const at = msg ? st.indexOf(msg) : -1
      // The stack text AFTER the message itself (the message is never scanned, whatever its lines look like).
      const rest = at >= 0 ? st.slice(at + msg.length) : st.split("\n").slice(1).join("\n")
      frames = rest.split("\n").map((l) => l.slice(0, MAX_LINE)).filter((l) => /^\s+at\s/.test(l)).map((l) => l.match(/\(?([^()\s]+?):(\d+):\d+\)?\s*$/)).filter(Boolean).slice(0, 6)
        .map((m: any) => `${String(m[1]).split(/[?#]/)[0].replace(/^.*?\/(src|node_modules)\//, "$1/")}:${m[2]}`)
    } catch { frames = [] }
    return `[foulad] unexpected error: ${errorClass(e)} route=${route} request_id=${rid} frames=${frames.join(" < ") || "-"}`
  } catch {
    return "[foulad] unexpected error: [undescribable]"
  }
}
