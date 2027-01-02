import crypto from "node:crypto"
import { ADDED_REPORTS, isAddedReport, parseReportFilters } from "./report-catalog"

/**
 * Signed client for the private ERP gateway (sfoulad/sedra-erp gateway/sedra_erp_gateway.py and
 * endpoint/sedra_erp/api.py, PR #9 to #12; contract in docs/contracts/erp-gateway.md, ADR 0021). Core talks to ERP
 * only through this client, with a service identity (key id + signing secret). The originating Sedra actor travels
 * in the request body (`actor`, `correlation_id`) and is stored by ERP on each document for its audit trail; it is
 * never a header.
 *
 * Environment (names only): SEDRA_ERP_GATEWAY_URL, SEDRA_ERP_KEY_ID, SEDRA_ERP_SIGNING_SECRET. Unset means not
 * configured: nothing is sent and outbox rows wait.
 *
 * Never logs or returns the secret, the signature or the request/response body (the event may hold a customer's
 * display name). Outcomes carry reason codes only.
 */

export const APPLY_EVENT_PATH = "/api/method/sedra_erp.api.apply_event"
export const STATUS_PATH = "/api/method/sedra_erp.api.status"
export const RECONCILE_PATH = "/api/method/sedra_erp.api.reconcile"
export const PROVISION_PATH = "/v1/provision"
export const PROVISION_STATUS_PATH = "/v1/provision_status"
export const FEED_PATH = "/api/method/sedra_erp.api.feed_events"
export const REPORT_PATH = "/api/method/sedra_erp.api.report"
export const DOCUMENT_PATH = "/api/method/sedra_erp.api.document"
export const PING_PATH = "/api/method/ping"
/** The gateway's business id rule (BUSINESS_RE). */
export const ERP_BUSINESS_ID_RE = /^[a-z0-9]{4,40}$/
/** The gateway's limits: body size and the timestamp window. */
export const ERP_MAX_BODY_BYTES = 256 * 1024
/** The gateway allows a merchant profile (logo included) up to 1 MiB on the provisioning path. */
export const ERP_MAX_PROVISION_BODY_BYTES = 1024 * 1024
export const ERP_WINDOW_S = 120
export const ERP_MAX_NONCE_CHARS = 64
export const ERP_DEFAULT_TIMEOUT_MS = 15_000

export type ErpGatewayConfig = { url: string; keyId: string; secret: string; timeoutMs: number }

/**
 * The gateway URL must be https, with no path, query or credentials (the request paths are fixed by the contract and the
 * signature covers them). Plain http is accepted only for a loopback or private-network host (a local test gateway).
 */
export function gatewayUrlAllowed(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== "/")) return false
  if (u.protocol === "https:") return true
  if (u.protocol !== "http:") return false
  const h = u.hostname.replace(/^\[|\]$/g, "")
  // Railway's private network has no TLS: the gateway is reached at <service>.railway.internal over plain http.
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.railway\.internal$/.test(h)) return true
  return h === "localhost" || h === "::1" || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
}

/** The gateway configuration from the environment, or null when any value is missing. */
export function erpGatewayConfig(env: Record<string, string | undefined> = process.env): ErpGatewayConfig | null {
  const url = String(env.SEDRA_ERP_GATEWAY_URL ?? "").trim().replace(/\/+$/, "")
  const keyId = String(env.SEDRA_ERP_KEY_ID ?? "").trim()
  const secret = String(env.SEDRA_ERP_SIGNING_SECRET ?? "")
  if (!url || !keyId || !secret) return null
  if (!gatewayUrlAllowed(url)) return null
  return { url, keyId, secret, timeoutMs: ERP_DEFAULT_TIMEOUT_MS }
}

const sha256Hex = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex")

/** Byte for byte the gateway's signing_string: "METHOD\nPATH\nBUSINESS\nTIMESTAMP\nNONCE\nsha256hex(body)". */
export function signingString(method: string, path: string, business: string, ts: string, nonce: string, body: Buffer): string {
  return [method, path, business, ts, nonce, sha256Hex(body)].join("\n")
}

/** Hex HMAC-SHA256(secret, signing string), the gateway's sign(). Secret and string are UTF-8 encoded. */
export function signRequest(secret: string, method: string, path: string, business: string, ts: string, nonce: string, body: Buffer): string {
  return crypto.createHmac("sha256", Buffer.from(secret, "utf8")).update(Buffer.from(signingString(method, path, business, ts, nonce, body), "utf8")).digest("hex")
}

/** A one-time nonce: 128 random bits, 32 hex characters (the gateway accepts at most 64). */
export const newNonce = () => crypto.randomBytes(16).toString("hex")

export function signedHeaders(cfg: Pick<ErpGatewayConfig, "keyId" | "secret">, method: string, path: string, business: string, body: Buffer, nowMs = Date.now(), nonce = newNonce()): Record<string, string> {
  const ts = String(Math.floor(nowMs / 1000))
  return {
    "X-Sedra-Key-Id": cfg.keyId,
    "X-Sedra-Timestamp": ts,
    "X-Sedra-Nonce": nonce,
    "X-Sedra-Business": business,
    "X-Sedra-Signature": signRequest(cfg.secret, method, path, business, ts, nonce, body),
  }
}

/**
 * `Retry-After` handling (RFC 9110 section 10.2.3). The header is the server's own statement of when a retry can succeed, so Core
 * honours it as a LOWER BOUND on its next delay for retryable ERP answers; it never shortens Core's backoff, never changes an attempt
 * count and never turns a retryable answer into anything else. Core never trusts the value without bound: it is clamped here to
 * ERP_RETRY_AFTER_PARSE_MAX_MS and again by each caller to its own cap (outbox: ERP_RETRY_AFTER_OUTBOX_CAP_MS, provisioning:
 * ERP_RETRY_AFTER_PROVISION_CAP_MS), so a hostile or broken header cannot stall delivery beyond that cap.
 */
export const ERP_RETRY_AFTER_PARSE_MAX_MS = 7 * 24 * 60 * 60_000
const HTTP_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const MONTH = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)"
const TIME = "(\\d{2}):(\\d{2}):(\\d{2})"
const SHORT_DAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)"
const LONG_DAY = "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)"
const IMF_DATE = new RegExp(`^${SHORT_DAY}, (\\d{2}) ${MONTH} (\\d{4}) ${TIME} GMT$`, "i")
const RFC850_DATE = new RegExp(`^${LONG_DAY}, (\\d{2})-${MONTH}-(\\d{2}) ${TIME} GMT$`, "i")
const ASCTIME_DATE = new RegExp(`^${SHORT_DAY} ${MONTH} ([ \\d]\\d) ${TIME} (\\d{4})$`, "i")

/**
 * Parses a `Retry-After` header value into milliseconds from `nowMs`: delta-seconds (digits only) or an HTTP-date (IMF-fixdate, and the
 * obsolete RFC 850 and asctime forms). Returns null for anything missing or invalid (not a string, empty, negative, signed, fractional,
 * exponent, NaN, Infinity, a date that does not exist), 0 for a date that is not in the future, and otherwise a whole number of
 * milliseconds clamped to ERP_RETRY_AFTER_PARSE_MAX_MS. Pure: the clock is a parameter.
 */
export function parseRetryAfter(value: unknown, nowMs: number = Date.now()): number | null {
  if (typeof value !== "string") return null
  const v = value.trim()
  if (!v || v.length > 64) return null
  if (/^\d+$/.test(v)) {
    const digits = v.replace(/^0+(?=\d)/, "")
    // More than 9 digits is over 31 years: far above the clamp, and never converted to a possibly imprecise number.
    return digits.length > 9 ? ERP_RETRY_AFTER_PARSE_MAX_MS : Math.min(ERP_RETRY_AFTER_PARSE_MAX_MS, Number(digits) * 1000)
  }
  if (!Number.isFinite(nowMs)) return null
  let day: number, mon: string, year: number, hh: number, mm: number, ss: number
  let m: RegExpExecArray | null
  if ((m = IMF_DATE.exec(v))) [day, mon, year, hh, mm, ss] = [Number(m[1]), m[2], Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])]
  else if ((m = RFC850_DATE.exec(v))) [day, mon, year, hh, mm, ss] = [Number(m[1]), m[2], Number(m[3]) < 70 ? 2000 + Number(m[3]) : 1900 + Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])]
  else if ((m = ASCTIME_DATE.exec(v))) [day, mon, year, hh, mm, ss] = [Number(m[2].trim()), m[1], Number(m[6]), Number(m[3]), Number(m[4]), Number(m[5])]
  else return null
  const month = HTTP_MONTHS.indexOf(mon.toLowerCase())
  if (month < 0 || hh > 23 || mm > 59 || ss > 59) return null
  const t = Date.UTC(year, month, day, hh, mm, ss)
  const d = new Date(t)
  // A date that does not exist (31 February, day 0) rolls over in Date.UTC: refuse it instead of guessing.
  if (!Number.isFinite(t) || d.getUTCFullYear() !== year || d.getUTCMonth() !== month || d.getUTCDate() !== day) return null
  const diff = t - nowMs
  return diff <= 0 ? 0 : Math.min(ERP_RETRY_AFTER_PARSE_MAX_MS, Math.ceil(diff))
}

/** At most this long is honoured for an outbox event: the existing backoff ceiling (ERP_BACKOFF_MAX_MS in outbox.ts, 1 hour). */
export const ERP_RETRY_AFTER_OUTBOX_CAP_MS = 60 * 60_000
/** At most this long is honoured for a provisioning pause: 3 hours (the existing pauses are 10 and 30 minutes; the provisioner's creation limit is hourly). */
export const ERP_RETRY_AFTER_PROVISION_CAP_MS = 3 * 60 * 60_000

/**
 * The delay to use: Core's own `baseMs`, raised to what the server asked for but never above `capMs`, never below `baseMs`. With no usable
 * `retryAfterMs` (undefined, null, NaN, zero, negative) the result is exactly `baseMs`. Pure.
 */
export function applyRetryAfter(baseMs: number, retryAfterMs: number | null | undefined, capMs: number): number {
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return baseMs
  return Math.max(baseMs, Math.min(capMs, Math.round(retryAfterMs)))
}

/**
 * A Retry-After hint is relative to the moment the answer arrived, but callers schedule from the start of their pass (`now`). Adds the
 * real time the pass has already run so a row answered late in a pass is never retried earlier than the server asked. Anything that is not
 * a positive finite hint is returned unchanged (and then ignored by applyRetryAfter). Pure.
 */
export function elapsedAdjustedRetryAfter(retryAfterMs: number | null | undefined, elapsedMs: number): number | null | undefined {
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return retryAfterMs
  return retryAfterMs + (Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0)
}

/** The parsed Retry-After of a transport answer, kept only when positive (zero asks for nothing Core does not already do). */
const retryAfterOf = (ms: number | null | undefined): { retry_after_ms?: number } => (typeof ms === "number" && ms > 0 ? { retry_after_ms: ms } : {})

/**
 * What happened to one apply_event call (contract: PR #9 status table).
 *  - `applied`: 200 with `{"message": {"ok": true, "document": ..., "duplicate": bool}}`; `duplicate` means ERP had already
 *    applied this event id, which is as good as applied.
 *  - `not_provisioned`: the business has no ERP site (the app answers 404 for an unknown site). The event waits.
 *  - `retryable`: network, timeout, 401 (key rotation or clock: a fix on Core's or the gateway's side), 408, 425, 429,
 *    500, 502, 503, a 2xx without a document name.
 *  - `permanent`: 403 (business binding mismatch), 422 (invalid or rejected), every other 4xx, or a request the gateway
 *    would refuse anyway. The event goes to the dead letter.
 */
export type ErpOutcome =
  | { kind: "applied"; document: string; status: number; duplicate: boolean; /** The `quotation` block ERP returns with quotation events (ERP-computed totals and status). */ result?: Record<string, unknown> }
  | { kind: "not_provisioned"; reason: "erp_site_missing"; status: 404 }
  | { kind: "retryable"; reason: string; status: number | null; /** What the server asked for in `Retry-After` (milliseconds, parsed and clamped by parseRetryAfter), only on 429 and 5xx answers that carried a usable value. A lower bound for the next attempt, never a replacement for Core's backoff (applyRetryAfter). */ retry_after_ms?: number }
  | { kind: "permanent"; reason: string; status: number | null; /** ERP's machine-readable `rejected` code, verbatim, only when it is a plain lowercase code word (never free text). */ code?: string }

/**
 * The ERP `rejected` codes Core knows by name (the codes documented in erp-expenses.md in sedra-erp). Any 422 `rejected` carries its
 * code into an expense.* dead-letter reason, known or not (see classifyResponse); this set only decides which codes the merchant
 * vocabulary shows as themselves (syncReasonOf), the rest read `rejected_other`.
 * `tax_registration_unknown` is the code ERP confirmed for a tax-registration status it cannot determine: held for a person, never retried. Further
 * codes can be added without a deploy through SEDRA_ERP_EXPENSE_HOLD_CODES (comma separated, plain code words).
 */
export const EXPENSE_HOLD_CODES: ReadonlySet<string> = new Set([
  "period_closed", "duplicate_reference", "already_reversed", "not_an_expense", "supplier_missing", "supplier_duplicate", "invalid_expense_account", "invalid_funding_account", "tax_not_configured",
  "tax_registration_unknown",
  // Opening balances and VAT settlement (erp-accounting-setup.md, erp-vat-payments): permanent refusals, held for a person, never retried.
  "opening_date_mismatch", "opening_unbalanced", "unknown_bank_account", "opening_account_missing", "vat_period_not_filed", "vat_payment_date", "vat_not_registered", "funding_account_missing", "settlement_cancelled",
])
const CODE_WORD = /^[a-z][a-z0-9_]{1,39}$/
export const expenseHoldCodes = (env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> => {
  const extra = String(env.SEDRA_ERP_EXPENSE_HOLD_CODES ?? "").split(",").map((x) => x.trim()).filter((x) => CODE_WORD.test(x))
  return extra.length ? new Set([...EXPENSE_HOLD_CODES, ...extra]) : EXPENSE_HOLD_CODES
}
/** ERP is up but the site's accounting migration has not finished (503 `migration_not_ready`): a deploy gate, not a refusal. Retried with backoff under the same event id, bounded in time (ERP_NOT_READY_CAP_MS). */
export const ERP_NOT_READY = "erp_not_ready"

/**
 * ERP holds a tax-sensitive posting whose date has no known VAT registration status (503 with code `tax_registration_unknown` or
 * `tax_registration_required`; contract: sedra-internal-contracts issue 39). Nothing was posted. It is a hold, never a refusal: the
 * event waits under the same event id until a registration record covers its date, and is never read as "not registered".
 */
export const ERP_REGISTRATION_HOLD_CODES = ["tax_registration_unknown", "tax_registration_required"] as const
export const ERP_REGISTRATION_HOLD_PREFIX = "registration_hold:"
export const registrationHoldReason = (code: string) => `${ERP_REGISTRATION_HOLD_PREFIX}${code}`
export const isRegistrationHoldReason = (reason: unknown): reason is string => typeof reason === "string" && reason.startsWith(ERP_REGISTRATION_HOLD_PREFIX)
export const registrationHoldCodeOf = (reason: string) => reason.slice(ERP_REGISTRATION_HOLD_PREFIX.length)

/**
 * Codes the ERP answers with 422 for a tax-treatment or credit-note state that a retry cannot change (sedra-erp #122; contract:
 * docs/contracts/erp-gateway.md, Per-line tax treatment and Amount-aware cancellation). classifyResponse already reads every 422 as
 * permanent and keeps the code, so none of them is retried or held for a replay; this list names them for tests and for the audit
 * trail. (Branching on `credit_note_open` lives in ERP_RELATED_TRANSACTION_HOLD_CODES / classifyPermanentRefusal below.)
 */
export const ERP_TAX_TREATMENT_PERMANENT_CODES = [
  "tax_treatment_mismatch", "line_tax_incomplete", "line_tax_class_conflict", "cancel_amount_incomplete", "cancel_amount_invalid", "credit_note_open", "refund_credit_note_required",
] as const

/**
 * ERP 422 codes that the ERP's PUBLISHED contract classes as "permanent, Core holds, resolvable by a related transaction under the SAME event id"
 * (sedra-erp docs/core-contracts/erp-held-event-release.md, Classification table, and erp-tax-registration.md, amount-aware order.cancelled).
 * ERP returns no machine-readable "resolvable by" field and names no blocking document: its body is `error`, `code`, free-text `detail` and
 * `event_id`. So the hold is decided strictly on 422 + this code + the event type, never on `detail`, and the dependency (a payment.refunded of
 * the same order) is derived by Core. Everything else stays what it was: dead-lettered at once (including `refund_credit_note_required`, whose
 * resolution is a corrected payload, i.e. a NEW event, which the owner directive forbids reusing the old id for).
 */
export const ERP_RELATED_TRANSACTION_HOLD_CODES: Readonly<Record<string, { types: readonly string[]; hold_reason: string; resolved_by_type: string }>> = {
  credit_note_open: { types: ["order.cancelled"], hold_reason: "erp_credit_note_open", resolved_by_type: "payment.refunded" },
}
export type PermanentRefusalClass = { kind: "hold_related_transaction"; code: string; hold_reason: string; resolved_by_type: string } | { kind: "dead_letter" }
/** Pure: does this permanent refusal become a recoverable hold (status held, original event untouched) or the dead letter? */
export function classifyPermanentRefusal(outcome: { status: number | null; code?: string }, eventType: string): PermanentRefusalClass {
  const rule = outcome.status === 422 && outcome.code && Object.prototype.hasOwnProperty.call(ERP_RELATED_TRANSACTION_HOLD_CODES, outcome.code) ? ERP_RELATED_TRANSACTION_HOLD_CODES[outcome.code] : null
  return rule && rule.types.includes(eventType) ? { kind: "hold_related_transaction", code: outcome.code as string, hold_reason: rule.hold_reason, resolved_by_type: rule.resolved_by_type } : { kind: "dead_letter" }
}

/** The dead-letter reason of a permanent refusal: ERP's machine code is appended when it sent one. */
export const permanentReason = (outcome: { reason: string; code?: string }) => (outcome.code ? `${outcome.reason}:${outcome.code}` : outcome.reason)

/** A safe reason suffix: Frappe's exception class name (never its message). */
const excType = (body: any) => {
  const t = typeof body?.exc_type === "string" ? body.exc_type : ""
  return /^[A-Za-z0-9_.]{1,64}$/.test(t) ? `:${t}` : ""
}

/** Frappe wraps a whitelisted method's return value as `{"message": ...}`; the gateway's own answers are flat. */
const unwrap = (body: any) => (body && typeof body === "object" && body.message && typeof body.message === "object" ? body.message : body)

/** The ERP error code words Core keeps (never the free-text `detail`, which can name documents and customers). */
const ERP_ERRORS = new Set(["invalid", "rejected", "unauthorized", "business binding mismatch", "busy, retry", "internal, retry"])
const errWord = (m: any) => {
  const e = typeof m?.error === "string" ? m.error : ""
  return ERP_ERRORS.has(e) ? `:${e.replace(/[^a-z]+/g, "_")}` : ""
}

/** The document name stored for an applied decision that created no accounting document. */
export const NO_DOCUMENT = "(no document)"

/** Pure classification of a gateway answer to apply_event (status and parsed JSON body, or null). */
export function classifyResponse(status: number, body: any, retryAfterMs?: number | null): ErpOutcome {
  const m = unwrap(body)
  // Retry-After is read for 429 and 5xx only (the answers that mean "later"), and only adds a field: the reason and the kind never change.
  const ra = status === 429 || status >= 500 ? retryAfterOf(retryAfterMs) : {}
  if (status >= 200 && status < 300) {
    let doc = m?.ok === true && typeof m?.document === "string" ? m.document.trim() : ""
    const plain = (v: any) => v && typeof v === "object" && !Array.isArray(v) && JSON.stringify(v).length <= 32_000 ? (v as Record<string, unknown>) : undefined
    // The provider fee events that post nothing (a dismissal, receipts recorded as settled) answer 200 with `document: null` and a `result`
    // that names the decision: that answer IS the acknowledgement (erp-provider-fees.md). A payout or a fee that ERP HOLDS for a person is answered the same
    // way (`result.settlement` or `result.fee` held): it is acknowledged, and the result is kept so Core knows it is still undecided. Any other document-less answer stays a retry.
    const noDocument = m?.ok === true && m?.document === null && !!plain(m?.result) && ((m.result as any).outcome === "dismiss" || "receipts_settled" in (m.result as any) || (m.result as any).settlement === "held" || (m.result as any).fee === "held")
    if (noDocument) doc = NO_DOCUMENT
    // A provider fee or payout result (e.g. a held payout) is kept on the row for Core's own payout eligibility check; it carries no free text of ERP's.
    const result = plain(m?.quotation) ?? (m?.ok === true ? plain(m?.result) : undefined)
    return doc && doc.length <= 140 ? { kind: "applied", document: doc, status, duplicate: m?.duplicate === true, ...(result ? { result } : {}) } : { kind: "retryable", reason: "missing_document_name", status }
  }
  // ERP's readiness gate answers 503 with code `migration_not_ready` for every event type. Nothing was posted; it is never a 422.
  if (status === 503 && m?.code === "migration_not_ready") return { kind: "retryable", reason: ERP_NOT_READY, status, ...ra }
  const holdCode = status === 503 && typeof m?.code === "string" ? (ERP_REGISTRATION_HOLD_CODES as readonly string[]).find((x) => x === m.code) : undefined
  if (holdCode) return { kind: "retryable", reason: registrationHoldReason(holdCode), status, ...ra }
  if (status === 401) return { kind: "retryable", reason: "http_401", status }
  // 423: the business is suspended; the suspension ends, so the event waits (bounded by the attempt cap, then a person retries it).
  if (status === 408 || status === 423 || status === 425 || status === 429 || status >= 500) return { kind: "retryable", reason: `http_${status}`, status, ...ra }
  // The gateway answers a path outside its allowlist with {"error":"not found"}: that is a contract mismatch, permanent.
  // Any other 404 is Frappe's answer for a site that does not exist yet.
  if (status === 404 && !(body && body.error === "not found")) return { kind: "not_provisioned", reason: "erp_site_missing", status: 404 }
  // The machine `code` is kept whatever the `error` word is (ERP answers refund_enrichment_incomplete, reversal_invalid, reversal_not_authorized as error "invalid").
  const code = typeof m?.code === "string" && CODE_WORD.test(m.code) ? m.code : null
  return { kind: "permanent", reason: `http_${status}${errWord(m) || excType(body)}`, status, ...(code ? { code } : {}) }
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: Buffer; signal?: AbortSignal; redirect?: "manual" | "error" | "follow" }) => Promise<{ status: number; text(): Promise<string>; headers?: { get(name: string): string | null } }>

export type ErpSendOptions = { fetchImpl?: FetchLike; nowMs?: number; nonce?: string; requestId?: string }

export type Transport = { kind: "response"; status: number; body: any; /** Parsed `Retry-After` in milliseconds (see parseRetryAfter), when the answer carried a usable one. */ retry_after_ms?: number } | { kind: "retryable" | "permanent"; reason: string; status: null }

/** An unsigned trace id the gateway forwards to ERP when it matches ^[A-Za-z0-9_.:-]{8,64}$ (otherwise it derives one from the nonce). */
export const traceId = (s: string) => String(s ?? "").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 64).padEnd(8, "0")

/** Sends one signed call and returns the raw status and parsed body. Never throws. */
export async function transport(cfg: ErpGatewayConfig, method: "GET" | "POST", path: string, business: string, body: Buffer, opts: ErpSendOptions = {}): Promise<Transport> {
  if (!ERP_BUSINESS_ID_RE.test(business)) return { kind: "permanent", reason: "invalid_business_id", status: null }
  const maxBody = path === PROVISION_PATH ? ERP_MAX_PROVISION_BODY_BYTES : ERP_MAX_BODY_BYTES
  if (body.length > maxBody) return { kind: "permanent", reason: "body_too_large", status: null }
  const nonce = opts.nonce ?? newNonce()
  if (!nonce || nonce.length > ERP_MAX_NONCE_CHARS) return { kind: "permanent", reason: "invalid_nonce", status: null }
  const headers: Record<string, string> = { ...signedHeaders(cfg, method, path, business, body, opts.nowMs ?? Date.now(), nonce), "Content-Type": "application/json", Accept: "application/json" }
  if (opts.requestId) headers["X-Sedra-Request-Id"] = traceId(opts.requestId)
  const f = (opts.fetchImpl ?? (globalThis.fetch as any)) as FetchLike
  let res: Awaited<ReturnType<FetchLike>>
  try {
    // Redirects are never followed: the signature binds this exact path and host. A new nonce is used for every attempt
    // (the gateway accepts each nonce once), so a retry is a new request that relies on ERP's idempotency by event_id.
    res = await f(cfg.url + path, { method, headers, ...(method === "GET" ? {} : { body }), signal: AbortSignal.timeout(cfg.timeoutMs), redirect: "manual" })
  } catch (e: any) {
    const name = String(e?.name ?? "")
    return { kind: "retryable", reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network", status: null }
  }
  let parsed: any = null
  try {
    parsed = JSON.parse(await res.text())
  } catch {
    parsed = null
  }
  let retryAfter: number | null = null
  try {
    retryAfter = parseRetryAfter(res.headers?.get("retry-after"), opts.nowMs ?? Date.now())
  } catch {
    retryAfter = null
  }
  return { kind: "response", status: res.status, body: parsed, ...retryAfterOf(retryAfter) }
}

/** Sends one signed apply_event style call. Never throws: every failure becomes an outcome with a reason code. */
export async function sendSigned(cfg: ErpGatewayConfig, method: "GET" | "POST", path: string, business: string, body: Buffer, opts: ErpSendOptions = {}): Promise<ErpOutcome> {
  const t = await transport(cfg, method, path, business, body, opts)
  return t.kind === "response" ? classifyResponse(t.status, t.body, t.retry_after_ms) : t
}

/** The actor sent to ERP: `{user_id, role}` matching ^[A-Za-z0-9_.:@-]{1,64}$ (ERP stores it on the document). */
export type ErpWireActor = { user_id: string; role: string }
const SHORT_RE = /^[A-Za-z0-9_.:@-]{1,64}$/
const ID_RE = /^[A-Za-z0-9_.:-]{8,96}$/
const shorten = (s: string, re: RegExp, fallback: string, max: number) => {
  const v = String(s ?? "").replace(/[^A-Za-z0-9_.:@-]/g, "_").slice(0, max)
  return re.test(v) ? v : fallback
}
export const wireActor = (id: string | null | undefined, role: string): ErpWireActor => ({ user_id: shorten(id ?? "", SHORT_RE, "system", 64), role: shorten(role, SHORT_RE, "system", 64) })
/** correlation_id must match ^[A-Za-z0-9_.:-]{8,96}$ and is required; it is stable across retries of one event. */
export const wireCorrelation = (correlationId: string | null | undefined, eventId: string) => {
  const v = String(correlationId ?? "").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 96)
  if (ID_RE.test(v)) return v
  return String(eventId).replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 96).padEnd(8, "0")
}

/**
 * The exact request body of POST /api/method/sedra_erp.api.apply_event (PR #9): `{"event": {...}, "actor":
 * {"user_id", "role"}, "correlation_id"}`. ERP rejects any other top-level key and any unknown field inside `event`
 * with 422, so Core's own reconciliation figures never travel in it.
 */
export function applyEventBody(event: Record<string, unknown>, actor: ErpWireActor, correlationId: string): Buffer {
  return Buffer.from(JSON.stringify({ event, actor, correlation_id: correlationId }), "utf8")
}

export function applyEvent(cfg: ErpGatewayConfig, business: string, event: Record<string, unknown>, actor: ErpWireActor, correlationId: string, opts: ErpSendOptions = {}) {
  return sendSigned(cfg, "POST", APPLY_EVENT_PATH, business, applyEventBody(event, actor, correlationId), { requestId: correlationId, ...opts })
}

/** Provisioning agent states (sedra-erp provisioning/agent.py): requested, db_ready, registered, configured, active. */
export const ERP_AGENT_STATES = ["requested", "db_ready", "registered", "configured", "active"] as const
export type ErpAgentState = (typeof ERP_AGENT_STATES)[number]
export type ProvisionOutcome =
  | { kind: "state"; state: ErpAgentState; error: string | null; status: number }
  | { kind: "not_started"; status: 404 }
  | { kind: "retryable"; reason: string; status: number | null; retry_after_ms?: number }
  /**
   * The provisioner is full or rate limited (its limits: 150 businesses in total, 30 creations per hour, one at a time). Not a
   * failure of the business: it waits, is not counted toward `failed`, and no further start is attempted for a while.
   */
  | { kind: "capacity"; reason: "business_limit_reached" | "rate_limited"; status: number | null; /** The provisioner's `Retry-After` in milliseconds, when it sent a usable one: a lower bound on the pause (capacityHit). */ retry_after_ms?: number }
  | { kind: "permanent"; reason: string; status: number | null }

/** The words (error or detail) with which the provisioner reports that it is full. Only the matched class is kept, never the text. */
const CAPACITY_WORDS = /(business[ _-]?limit|max[ _-]?businesses|capacity|limit[ _-]reached|quota)/i
const wordOf = (v: any) => (typeof v === "string" ? v.slice(0, 200) : "")

/** POST /v1/provision answers 200 (active) or 202 (running); GET /v1/provision_status 200, or 404 when never provisioned. Flat JSON. */
export function classifyProvision(status: number, body: any, retryAfterMs?: number | null): ProvisionOutcome {
  const ra = retryAfterOf(retryAfterMs)
  if ((status === 200 || status === 202) && body?.ok === true && (ERP_AGENT_STATES as readonly string[]).includes(body.state)) {
    const err = typeof body.error === "string" && body.error ? "step_failed" : null
    return { kind: "state", state: body.state, error: err, status }
  }
  // "not provisioned" (provision_status) and "not_provisioned" (shared-database placement): ERP has no ledger for this business.
  if (status === 404 && (body?.error === "not provisioned" || body?.error === "not_provisioned")) return { kind: "not_started", status: 404 }
  // Shared-database ERP refuses a start without Core's entitlement: a contract mismatch, never retried blindly.
  if (status === 422 && body?.error === "entitlement_required") return { kind: "permanent", reason: "entitlement_required", status }
  if (status >= 300 && body?.code === "capacity_exhausted") return { kind: "capacity", reason: "business_limit_reached", status, ...ra }
  if (status >= 300 && (CAPACITY_WORDS.test(wordOf(body?.error)) || CAPACITY_WORDS.test(wordOf(body?.detail)))) return { kind: "capacity", reason: "business_limit_reached", status, ...ra }
  if (status === 429) return { kind: "capacity", reason: "rate_limited", status, ...ra }
  if (status === 401 || status === 408 || status === 425 || status === 429 || status >= 500) return { kind: "retryable", reason: `http_${status}`, status, ...(status === 429 || status >= 500 ? ra : {}) }
  if (status >= 200 && status < 300) return { kind: "retryable", reason: "unexpected_provision_answer", status }
  return { kind: "permanent", reason: `http_${status}${errWord(body)}`, status }
}

const fromTransport = (t: Transport, classify: (s: number, b: any, retryAfterMs?: number | null) => ProvisionOutcome): ProvisionOutcome => (t.kind === "response" ? classify(t.status, t.body, t.retry_after_ms) : t)

/** ERP before the shared-database release validates the body strictly and refuses the `entitlement` field it does not know yet. */
const refusesEntitlementField = (t: Transport) => t.kind === "response" && t.status === 422 && t.body?.error === "invalid" && /unknown fields/i.test(String(t.body?.detail ?? ""))

/**
 * Starts or continues provisioning of a business (idempotent on the ERP side). `profile` is the merchant profile snapshot;
 * `entitlement` says why the ledger is created (entitlement.ts), as the shared-database ERP requires. An ERP that predates
 * the field answers 422 "unknown fields"; the start is then sent once more without it, so Core works with both releases.
 */
export async function provisionBusiness(cfg: ErpGatewayConfig, business: string, profile: Record<string, unknown>, opts: ErpSendOptions & { entitlement?: { basis: string; reference: string } | null } = {}): Promise<ProvisionOutcome> {
  const { entitlement, ...send } = opts
  const body = (p: Record<string, unknown>) => Buffer.from(JSON.stringify(p), "utf8")
  if (entitlement) {
    const t = await transport(cfg, "POST", PROVISION_PATH, business, body({ ...profile, entitlement }), send)
    if (!refusesEntitlementField(t)) return fromTransport(t, classifyProvision)
  }
  return fromTransport(await transport(cfg, "POST", PROVISION_PATH, business, body(profile), send), classifyProvision)
}

export async function provisionStatus(cfg: ErpGatewayConfig, business: string, opts: ErpSendOptions = {}): Promise<ProvisionOutcome> {
  return fromTransport(await transport(cfg, "GET", PROVISION_STATUS_PATH, business, Buffer.alloc(0), opts), classifyProvision)
}

export type ErpSiteStatus = { business_id: string; company: string | null; currency: string | null; schema: boolean; profile_version: number | null; /** Present once ERP reports what it supports (sedra-erp quotations proposal). */ event_types?: string[]; capabilities?: string[] }
/** GET sedra_erp.api.status: proves the site is bound to this business (business_id must equal the signed one). */
export async function siteStatus(cfg: ErpGatewayConfig, business: string, opts: ErpSendOptions = {}): Promise<{ kind: "ok"; status: ErpSiteStatus } | { kind: "not_ready"; reason: string; status: number | null } | { kind: "retryable"; reason: string; status: number | null }> {
  const t = await transport(cfg, "GET", STATUS_PATH, business, Buffer.alloc(0), opts)
  if (t.kind !== "response") return { kind: t.kind === "permanent" ? "not_ready" : "retryable", reason: t.reason, status: null }
  const m = unwrap(t.body)
  if (t.status === 200 && m?.ok === true && m.business_id === business) {
    return { kind: "ok", status: { business_id: m.business_id, company: typeof m.company === "string" ? m.company.slice(0, 140) : null, currency: typeof m.currency === "string" ? m.currency : null, schema: m.schema === true, profile_version: Number.isInteger(m.profile_version) ? m.profile_version : null,
      ...(Array.isArray(m.event_types) ? { event_types: m.event_types.filter((x: unknown) => typeof x === "string").slice(0, 100) } : {}), ...(Array.isArray(m.capabilities) ? { capabilities: m.capabilities.filter((x: unknown) => typeof x === "string").slice(0, 50) } : {}) } }
  }
  if (t.status === 404 || t.status === 403) return { kind: "not_ready", reason: `http_${t.status}`, status: t.status }
  return { kind: "retryable", reason: `http_${t.status}`, status: t.status }
}

export type ReconcileFound = { doctype: string; document: string; docstatus: number; posting_date: string; amount: number | null; outstanding: number | null; order_id?: string | null; is_return?: number | null; payment_type?: string | null; cancelled?: boolean; type?: string; amended_from?: string | null; currency?: string | null }
/** Per kind (invoice | credit_note | depreciation): what the ERP feed has published (issues and cancellations, counts and amounts). */
export type FeedTotals = Record<string, {
  published: number; published_amount: number; cancelled: number; cancelled_amount: number
  /** Invoice and credit note amounts per document currency (additive; absent from an ERP that predates it). */
  by_currency?: Record<string, { published_amount: number; cancelled_amount: number }>
}>
export type ReconcileResult = { kind: "ok"; found: Record<string, ReconcileFound>; missing: string[]; totals: { invoiced: number; receivable: number; invoices: number; received: number; payments: number; feed?: FeedTotals } } | { kind: "retryable" | "permanent"; reason: string; status: number | null }

/**
 * POST sedra_erp.api.reconcile (read-only, up to 500 event ids): which events have an accounting document, with amounts and state.
 * Takes Core event ids (outbound) and ERP feed ids `erp:<business>:<kind>:<document>:v1|v2` (inbound), plus `totals.feed`.
 */
export async function reconcileEvents(cfg: ErpGatewayConfig, business: string, eventIds: string[], opts: ErpSendOptions = {}): Promise<ReconcileResult> {
  const t = await transport(cfg, "POST", RECONCILE_PATH, business, Buffer.from(JSON.stringify({ event_ids: eventIds.slice(0, 500) }), "utf8"), opts)
  if (t.kind !== "response") return t
  const m = unwrap(t.body)
  if (t.status === 200 && m?.ok === true && m.found && typeof m.found === "object" && Array.isArray(m.missing)) return { kind: "ok", found: m.found, missing: m.missing, totals: m.totals ?? { invoiced: 0, receivable: 0, invoices: 0, received: 0, payments: 0 } }
  if (t.status === 401 || t.status === 408 || t.status === 429 || t.status >= 500) return { kind: "retryable", reason: `http_${t.status}`, status: t.status }
  return { kind: "permanent", reason: `http_${t.status}`, status: t.status }
}

export type FeedPage = { kind: "ok"; events: any[]; next: string | null; has_more: boolean } | { kind: "retryable" | "permanent"; reason: string; status: number | null }

/**
 * POST sedra_erp.api.feed_events (contract erp-core-v1): one page of ERP-originated events after `after` (null: from the
 * start), at most `limit` (1..100). Read-only on the ERP side; Core stores `next` only after the page is applied.
 */
export async function feedEvents(cfg: ErpGatewayConfig, business: string, after: string | null, limit = 100, opts: ErpSendOptions = {}): Promise<FeedPage> {
  const body: Record<string, unknown> = { limit: Math.min(100, Math.max(1, Math.floor(limit))) }
  if (after) body.after = after
  const t = await transport(cfg, "POST", FEED_PATH, business, Buffer.from(JSON.stringify(body), "utf8"), opts)
  if (t.kind !== "response") return t
  const m = unwrap(t.body)
  if (t.status === 200 && m?.ok === true && Array.isArray(m.events) && (m.next === null || typeof m.next === "string") && typeof m.has_more === "boolean") {
    return { kind: "ok", events: m.events, next: m.next, has_more: m.has_more }
  }
  if (t.status === 200) return { kind: "permanent", reason: "feed_malformed", status: 200 }
  if (t.status === 401 || t.status === 408 || t.status === 429 || t.status >= 500) return { kind: "retryable", reason: `http_${t.status}`, status: t.status }
  return { kind: "permanent", reason: `http_${t.status}`, status: t.status }
}

/** The read-only reports ERP computes from a business's own ledger (sedra-erp endpoint/sedra_erp/reports.py REPORTS). */
export const ERP_REPORTS = ["trial_balance", "profit_and_loss", "balance_sheet", "receivables", "vat", "general_ledger", "customer_statement", "supplier_statement", "cash_flow", "inventory_valuation", "budget_vs_actual", "cost_center_pl", "bank_reconciliation", "fixed_assets", "payment_plans", "receivables_ageing", "payables", "commitments", "customer_payment_behaviour", "product_profitability", "customer_profitability", "readiness", "vat_return", "closed_periods", ...ADDED_REPORTS] as const
export type ErpReportName = (typeof ERP_REPORTS)[number]
/** Reports for which ERP requires from_date (reports.py NEEDS_FROM). */
export const ERP_REPORTS_NEEDING_FROM: readonly ErpReportName[] = ["budget_vs_actual", "cost_center_pl", "profit_and_loss", "vat", "general_ledger", "customer_statement", "supplier_statement", "cash_flow", "customer_payment_behaviour", "product_profitability", "customer_profitability", "vat_return", "expenses"]
/** `filters`: the per-report filters of the added reports (report-catalog.ts), already typed; the original reports take none. */
export type ErpReportRequest = { report: ErpReportName; to_date: string; from_date?: string; account?: string; party_id?: string; statement_balance?: string | number; filters?: Record<string, string | number> }
export type ErpReportResult =
  | { kind: "ok"; report: Record<string, unknown> }
  | { kind: "invalid"; detail: string | null; status: 422 }
  | { kind: "not_found"; status: 404 }
  /** Added reports only: this ERP deployment does not have the report (404, an older ERP's 422 "report:") or its migration is not ready (503 migration_not_ready). Not an error and not a retry: "not available yet". */
  | { kind: "not_available"; reason: "report_unknown" | "migration_not_ready"; status: number }
  | { kind: "retryable" | "permanent"; reason: string; status: number | null }

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
/** Validates a report request against ERP's own rules before anything is sent (ERP rejects unknown keys with 422). */
export function erpReportBody(r: ErpReportRequest): Buffer | { invalid: string } {
  if (!(ERP_REPORTS as readonly string[]).includes(r.report)) return { invalid: "report" }
  if (!ISO_DATE.test(r.to_date)) return { invalid: "to_date" }
  if (r.from_date !== undefined && !ISO_DATE.test(r.from_date)) return { invalid: "from_date" }
  if (ERP_REPORTS_NEEDING_FROM.includes(r.report) && r.from_date === undefined) return { invalid: "from_date" }
  if (r.from_date && r.from_date > r.to_date) return { invalid: "from_date" }
  if (r.statement_balance !== undefined && r.report !== "bank_reconciliation") return { invalid: "statement_balance" }
  if (r.account !== undefined && r.report !== "general_ledger") return { invalid: "account" }
  if (r.party_id !== undefined && r.report !== "customer_statement" && r.report !== "supplier_statement") return { invalid: "party_id" }
  const f = parseReportFilters(r.report, r.filters ?? {})
  if (!f.ok) return { invalid: f.field }
  const body: Record<string, unknown> = { report: r.report, to_date: r.to_date }
  for (const k of ["from_date", "account", "party_id", "statement_balance"] as const) if (r[k] !== undefined) body[k] = r[k]
  Object.assign(body, f.value)
  return Buffer.from(JSON.stringify(body), "utf8")
}

/** POST sedra_erp.api.report: one read-only report from the business's own ledger. Amounts come back as numbers to 3 decimals. */
export async function erpReport(cfg: ErpGatewayConfig, business: string, req: ErpReportRequest, opts: ErpSendOptions = {}): Promise<ErpReportResult> {
  const body = erpReportBody(req)
  if (!Buffer.isBuffer(body)) return { kind: "invalid", detail: body.invalid, status: 422 }
  const t = await transport(cfg, "POST", REPORT_PATH, business, body, opts)
  if (t.kind !== "response") return t
  const m = unwrap(t.body)
  if (t.status === 200 && m?.ok === true && m.report === req.report) return { kind: "ok", report: m }
  if (isAddedReport(req.report)) {
    // ERP answers 503 migration_not_ready until a capability's schema exists; an ERP without the report answers 404 (route) or 422 "report: ..." / "body: unexpected shape" when it also got filters (reports.validate checks keys first). Never a crash, never an endless retry.
    if (t.status === 404) return { kind: "not_available", reason: "report_unknown", status: 404 }
    if (t.status === 503 && (m?.error === "migration_not_ready" || m?.code === "migration_not_ready")) return { kind: "not_available", reason: "migration_not_ready", status: 503 }
    if (t.status === 422 && typeof m?.detail === "string" && (m.detail.startsWith("report:") || m.detail.startsWith("body: unexpected shape"))) return { kind: "not_available", reason: "report_unknown", status: 422 }
  }
  if (t.status === 422) return { kind: "invalid", detail: typeof m?.detail === "string" ? m.detail.slice(0, 200) : null, status: 422 }
  if (t.status === 404) return { kind: "not_found", status: 404 }
  if (t.status === 401 || t.status === 408 || t.status === 429 || t.status >= 500) return { kind: "retryable", reason: `http_${t.status}`, status: t.status }
  return { kind: "permanent", reason: `http_${t.status}`, status: t.status }
}

export type ErpDocumentKind = "invoice" | "credit_note" | "receipt"
export type ErpDocumentResult =
  | { kind: "issued"; document: string; language: "en" | "ar"; sha256: string; size: number; pdf: Buffer }
  | { kind: "already_issued"; document: string; language: "en" | "ar"; sha256: string; issued_at: string | null }
  | { kind: "not_found"; status: 404 }
  | { kind: "invalid"; detail: string | null; status: 422 }
  | { kind: "retryable" | "permanent"; reason: string; status: number | null }

/**
 * POST sedra_erp.api.document: issues the merchant-branded PDF for the document an event created, ONCE per document and
 * language. The first answer carries the bytes; Core must store them (and the hash) as the authoritative copy, because every
 * later call answers 409 already_issued with the recorded hash only. The SHA-256 of the bytes is checked against ERP's.
 */
export async function erpDocument(cfg: ErpGatewayConfig, business: string, eventId: string, kind: ErpDocumentKind, language: "en" | "ar", opts: ErpSendOptions = {}): Promise<ErpDocumentResult> {
  if (!ID_RE.test(eventId) || !["invoice", "credit_note", "receipt"].includes(kind) || !["en", "ar"].includes(language)) return { kind: "invalid", detail: "request", status: 422 }
  return classifyDocument(await transport(cfg, "POST", DOCUMENT_PATH, business, Buffer.from(JSON.stringify({ event_id: eventId, kind, language }), "utf8"), opts), language)
}

/** Maps the transport result of a document call (shared by invoices and quotations). */
function classifyDocument(t: Transport, language: "en" | "ar"): ErpDocumentResult {
  if (t.kind !== "response") return t
  const m = unwrap(t.body)
  if (t.status === 200 && m?.ok === true && typeof m.pdf_base64 === "string" && typeof m.sha256 === "string") {
    const pdf = Buffer.from(m.pdf_base64, "base64")
    const sha = crypto.createHash("sha256").update(pdf).digest("hex")
    if (sha !== m.sha256) return { kind: "permanent", reason: "document_hash_mismatch", status: 200 }
    return { kind: "issued", document: String(m.document).slice(0, 140), language, sha256: sha, size: pdf.length, pdf }
  }
  if (t.status === 409 && m?.error === "already_issued" && typeof m.sha256 === "string") return { kind: "already_issued", document: String(m.document ?? "").slice(0, 140), language, sha256: m.sha256, issued_at: typeof m.issued_at === "string" ? m.issued_at : null }
  if (t.status === 404) return { kind: "not_found", status: 404 }
  if (t.status === 422) return { kind: "invalid", detail: typeof m?.detail === "string" ? m.detail.slice(0, 200) : null, status: 422 }
  if (t.status === 401 || t.status === 408 || t.status === 429 || t.status >= 500) return { kind: "retryable", reason: `http_${t.status}`, status: t.status }
  return { kind: "permanent", reason: `http_${t.status}`, status: t.status }
}

/** One Sedra quotation as ERP holds it (the `quotation` block of sedra_erp quotations.shape_state). Money is decimal strings, computed by ERP. */
export type ErpQuotationState = {
  quotation_id: string | null; document: string; version: number; status: "draft" | "sent" | "converted" | "lost" | "expired" | "cancelled"; erp_status: string | null; docstatus: number
  currency: string | null; date: string; valid_until: string | null; net_total: string; vat_total: string; grand_total: string
  lines: { sku: string | null; description: string | null; qty: string; price: string; amount: string }[]; taxes: { description: string | null; amount: string }[]; order_id: string | null; invoice: string | null
}
export type ReconcileQuotationsResult = { kind: "ok"; quotations: Record<string, ErpQuotationState>; missing: string[] } | { kind: "retryable" | "permanent"; reason: string; status: number | null }

/** POST sedra_erp.api.reconcile with `quotation_ids` (1 to 200 Sedra quotation ids): ERP's current number, status and computed totals. Read-only. */
export async function reconcileQuotations(cfg: ErpGatewayConfig, business: string, quotationIds: string[], opts: ErpSendOptions = {}): Promise<ReconcileQuotationsResult> {
  const ids = [...new Set(quotationIds)].slice(0, 200)
  if (!ids.length) return { kind: "ok", quotations: {}, missing: [] }
  const t = await transport(cfg, "POST", RECONCILE_PATH, business, Buffer.from(JSON.stringify({ quotation_ids: ids }), "utf8"), opts)
  if (t.kind !== "response") return t
  const m = unwrap(t.body)
  if (t.status === 200 && m?.ok === true && m.quotations && typeof m.quotations === "object") return { kind: "ok", quotations: m.quotations, missing: Array.isArray(m.missing_quotations) ? m.missing_quotations : [] }
  // An ERP that predates quotations rejects the unknown key (or the empty event_ids) with 422.
  if (t.status === 401 || t.status === 408 || t.status === 429 || t.status >= 500) return { kind: "retryable", reason: `http_${t.status}`, status: t.status }
  return { kind: "permanent", reason: `http_${t.status}`, status: t.status }
}

/** POST sedra_erp.api.document with kind "quotation": the PDF of a SENT quotation, once per language (same once-only rule as invoices). */
export async function erpQuotationDocument(cfg: ErpGatewayConfig, business: string, quotationId: string, language: "en" | "ar", opts: ErpSendOptions = {}): Promise<ErpDocumentResult> {
  if (!SHORT_RE.test(quotationId) || !["en", "ar"].includes(language)) return { kind: "invalid", detail: "request", status: 422 }
  return classifyDocument(await transport(cfg, "POST", DOCUMENT_PATH, business, Buffer.from(JSON.stringify({ quotation_id: quotationId, kind: "quotation", language }), "utf8"), opts), language)
}
