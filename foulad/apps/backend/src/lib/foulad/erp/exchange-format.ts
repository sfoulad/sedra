import { classifyResponse, type ErpOutcome, permanentReason, isRegistrationHoldReason } from "./client"

/**
 * The recorded-exchange bridge between Core and the ERP (sedra-erp docs/core-contracts/core-exchange-bridge.md, sections 1 to 3).
 *
 * Producer side: the exchange file (JSON Lines): a header, then one line per outbox row in delivery order, `payload` being the stored
 * immutable event body. This module holds the pure parts shared by the producer spec (integration-tests/http/erp-exchange-producer.spec.ts),
 * the staleness unit spec and the consumer: the file text, the structural rules (the same rules ERP's tools/core-exchange-check.py applies;
 * that checker stays the authority) and the flow manifest.
 *
 * Consumer side: a result line is fed through Core's real response handling (`classifyResponse`); `coreStateOf` states what Core's outbox
 * does with that answer (the state transitions of outbox.ts deliverOne). The producer spec asserts this mapping against the real
 * transitions on real Postgres, so the mirror cannot drift silently.
 *
 * Test tooling only: nothing here is called by the running application and no flag is read or changed.
 */

export type ExchangeEnvelope = { tenant: string; erp_business: string; actor: { user_id: string; role: string }; correlation_id: string }
export type ExchangeRow = { event_id: string; type: string; depends_on: string[]; envelope: ExchangeEnvelope; payload: Record<string, any> }
export type ExchangeHeader = { exchange: 1; synthetic: true; source: string; external?: string[] }

export const EXCHANGE_DIR = "foulad/qa/erp-exchange"
export const exchangePath = (flow: string) => `${EXCHANGE_DIR}/${flow}.jsonl`

/** Header `source`: repository, commit and flow (at most 200 characters, ERP's rule). */
export const exchangeSource = (sha: string, flow: string, note?: string) => `sfoulad/sedra ${sha} ${flow}${note ? ` ${note}` : ""}`.slice(0, 200)

export const exchangeText = (header: ExchangeHeader, rows: ExchangeRow[]) => [JSON.stringify(header), ...rows.map((r) => JSON.stringify(r))].join("\n") + "\n"

export const ID_RE = /^[A-Za-z0-9_.:-]{8,96}$/
export const SHORT_RE = /^[A-Za-z0-9_.:@-]{1,64}$/
export const CREDENTIAL_KEY = /(secret|passw(or)?d|token|api[_-]?key|private[_-]?key|signing[_-]?key|signature|authorization|credential|bearer)/i
const ROW_KEYS = ["depends_on", "envelope", "event_id", "payload", "type"]
const ENVELOPE_KEYS = ["actor", "correlation_id", "erp_business", "tenant"]
export const MAX_ROWS = 20_000
export const MAX_LINE_BYTES = 1_000_000

const credentialPaths = (node: unknown, path = ""): string[] => {
  if (Array.isArray(node)) return node.flatMap((v, i) => credentialPaths(v, `${path}[${i}]`))
  if (node && typeof node === "object") return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) => [...(CREDENTIAL_KEY.test(k) ? [path ? `${path}.${k}` : k] : []), ...credentialPaths(v, path ? `${path}.${k}` : k)])
  return []
}

/** The structural rules of the bridge's section 1 (a mirror of ERP's checker, for Core's own tests); [] when the text is well formed. */
export function harnessProblems(text: string): string[] {
  const out: string[] = []
  const lines = text.split("\n")
  if (lines.pop() !== "") out.push("no trailing newline")
  if (!lines.length) return [...out, "empty file"]
  let head: any
  try { head = JSON.parse(lines[0]) } catch { return [...out, "header is not JSON"] }
  if (head.exchange !== 1) out.push("header: exchange must be 1")
  if (head.synthetic !== true) out.push("header: synthetic must be true")
  if (typeof head.source !== "string" || head.source.length < 1 || head.source.length > 200) out.push("header: source must be 1 to 200 characters")
  if (Object.keys(head).some((k) => !["exchange", "synthetic", "source", "external"].includes(k))) out.push("header: unknown key")
  if (lines.length < 2) out.push("no rows")
  if (lines.length - 1 > MAX_ROWS) out.push("too many rows")
  const external = new Set<string>(Array.isArray(head.external) ? head.external : [])
  const seen = new Set<string>(), businesses = new Set<string>()
  for (const [i, l] of lines.slice(1).entries()) {
    const w = `row ${i + 1}`
    if (!l) { out.push(`${w}: blank line`); continue }
    if (Buffer.byteLength(l) > MAX_LINE_BYTES) out.push(`${w}: longer than ${MAX_LINE_BYTES} bytes`)
    let r: any
    try { r = JSON.parse(l) } catch { out.push(`${w}: not JSON`); continue }
    if (Object.keys(r).sort().join() !== ROW_KEYS.join()) { out.push(`${w}: keys`); continue }
    if (typeof r.event_id !== "string" || !ID_RE.test(r.event_id) || r.event_id !== r.payload?.event_id) out.push(`${w}: event_id`)
    if (typeof r.type !== "string" || r.type !== r.payload?.type) out.push(`${w}: type`)
    if (seen.has(r.event_id)) out.push(`${w}: duplicate event_id`)
    if (!Array.isArray(r.depends_on) || r.depends_on.length > 50 || new Set(r.depends_on).size !== r.depends_on.length) out.push(`${w}: depends_on shape`)
    else for (const d of r.depends_on) if (d === r.event_id || !(seen.has(d) || external.has(d))) out.push(`${w}: depends_on ${d} is not an earlier row`)
    const e = r.envelope
    if (!e || typeof e !== "object" || Object.keys(e).sort().join() !== ENVELOPE_KEYS.join()) out.push(`${w}: envelope keys`)
    else {
      if (!SHORT_RE.test(e.tenant ?? "") || !SHORT_RE.test(e.erp_business ?? "")) out.push(`${w}: tenant or erp_business`)
      if (!e.actor || Object.keys(e.actor).sort().join() !== "role,user_id" || !SHORT_RE.test(e.actor.user_id ?? "") || !SHORT_RE.test(e.actor.role ?? "")) out.push(`${w}: actor`)
      if (typeof e.correlation_id !== "string" || !ID_RE.test(e.correlation_id)) out.push(`${w}: correlation_id`)
      businesses.add(e.erp_business)
    }
    for (const p of [...credentialPaths(r.payload), ...credentialPaths(r.envelope)]) out.push(`${w}: credential-looking key ${p}`)
    seen.add(r.event_id)
  }
  if (businesses.size > 1) out.push("more than one erp_business in the file")
  return out
}

export const parseExchange = (text: string): { header: ExchangeHeader; rows: ExchangeRow[] } => {
  const lines = text.split("\n").filter((l) => l !== "")
  return { header: JSON.parse(lines[0]), rows: lines.slice(1).map((l) => JSON.parse(l)) }
}

/**
 * The flows of the exchange and the event types each committed file must hold (counts, not order: the order is what the outbox delivered, which the structural
 * rules check through depends_on). The producer spec asserts a fresh run against this table, and the unit spec asserts the committed files against it, so a file that
 * no longer matches what Core emits is caught without a database once the table changes with the code.
 */
export type FlowSpec = { flow: string; counts: Record<string, number> }
export const PRODUCED_FLOWS: FlowSpec[] = [
  { flow: "sale-payment", counts: { "customer.upserted": 1, "order.invoiced": 1, "payment.captured": 1, "product.upserted": 3, "tax.registration_upserted": 1 } },
  { flow: "standalone-refund", counts: { "customer.upserted": 1, "order.invoiced": 1, "payment.captured": 1, "payment.refunded": 1, "product.upserted": 2, "tax.registration_upserted": 1 } },
  { flow: "return", counts: { "customer.upserted": 1, "order.invoiced": 1, "order.returned": 1, "payment.captured": 1, "payment.refunded": 1, "product.upserted": 2, "tax.registration_upserted": 1 } },
  { flow: "cancellation", counts: { "customer.upserted": 2, "order.cancelled": 2, "order.invoiced": 2, "payment.captured": 1, "payment.refunded": 1, "product.upserted": 2, "tax.registration_upserted": 1 } },
  { flow: "payment-reversal", counts: { "customer.upserted": 1, "order.invoiced": 1, "payment.captured": 1, "payment.reversed": 1, "product.upserted": 1, "tax.registration_upserted": 1 } },
  { flow: "bank-statement-import", counts: { "bank.statement_imported": 1, "bank_account.upserted": 1 } },
  { flow: "purchase", counts: { "bank_account.upserted": 1, "product.upserted": 1, "purchase.invoiced": 1, "purchase.paid": 1, "purchase.refunded": 1, "purchase.returned": 1, "supplier.upserted": 1 } },
  { flow: "settlement", counts: { "chargeback.opened": 1, "customer.upserted": 1, "order.invoiced": 1, "payment.captured": 1, "payout.settled": 1, "product.upserted": 1, "tax.registration_upserted": 1 } },
  { flow: "inventory", counts: { "inventory.adjusted": 2, "inventory.counted": 1, "inventory.reversed": 1, "inventory.written_off": 1, "product.upserted": 1 } },
]
/** Produced elsewhere: line-tax-mixed by erp-line-tax-conformance.unit.spec.ts (builder-fed, copied here byte for byte); bank-allocation lives on feat/bank-statement-allocation (#393). */
export const EXTERNAL_FLOWS = ["line-tax-mixed"] as const
export const typeCounts = (rows: { type: string }[]) => Object.fromEntries(Object.entries(rows.reduce((m: Record<string, number>, r) => ({ ...m, [r.type]: (m[r.type] ?? 0) + 1 }), {})).sort(([a], [b]) => (a < b ? -1 : 1)))

/* ------------------------------------------------------------------------------------------------ consumer: the result file */

export type ResultAttempt = { http_status: number | null; code: string | null }
export type ResultLine = { event_id: string; http_status: number | null; body: any; state: "applied" | "rejected" | "held" | "not_sent"; sent?: boolean; attempts?: ResultAttempt[]; reason?: string | null; replay?: unknown; mutated_replay?: unknown }
export type ResultSummary = { summary: true; events: number; applied: number; rejected: number; held: number; not_sent: number; attempts?: number; mode?: string; source?: string; self_check?: boolean; core_evidence?: boolean }

export const parseResults = (text: string): { lines: ResultLine[]; summary: ResultSummary | null; problems: string[] } => {
  const problems: string[] = []
  const lines: ResultLine[] = []
  let summary: ResultSummary | null = null
  for (const [i, l] of text.split("\n").filter((x) => x !== "").entries()) {
    let o: any
    try { o = JSON.parse(l) } catch { problems.push(`result line ${i + 1}: not JSON`); continue }
    if (o?.summary === true) summary = o
    else lines.push(o)
  }
  return { lines, summary, problems }
}

/** What Core's outbox does with one answer (outbox.ts deliverOne). `untouched`: the row was never sent, so nothing happens to it. */
export type CoreState = { status: "applied" | "failed_permanent" | "pending" | "untouched"; reason: string | null; kind: ErpOutcome["kind"] | "not_sent"; duplicate?: boolean; hold?: string }

export function coreStateOf(line: Pick<ResultLine, "http_status" | "body">): CoreState {
  if (line.http_status === null || line.http_status === undefined) return { status: "untouched", reason: null, kind: "not_sent" }
  const o = classifyResponse(line.http_status, line.body ?? null)
  switch (o.kind) {
    case "applied": return { status: "applied", reason: null, kind: o.kind, duplicate: o.duplicate }
    case "permanent": return { status: "failed_permanent", reason: permanentReason(o), kind: o.kind }
    case "not_provisioned": return { status: "pending", reason: o.reason, kind: o.kind }
    case "retryable": return { status: "pending", reason: o.reason, kind: o.kind, ...(isRegistrationHoldReason(o.reason) ? { hold: o.reason } : {}) }
  }
}

/** ERP's label against Core's reading of the same answer. They agree when Core treats the answer the way the label says. */
export function agreement(line: Pick<ResultLine, "state" | "http_status" | "body">): { agree: boolean; core: CoreState; why: string } {
  const core = coreStateOf(line)
  const ok = (why = "") => ({ agree: true, core, why })
  const no = (why: string) => ({ agree: false, core, why })
  switch (line.state) {
    case "applied": return core.status === "applied" ? ok() : no(`ERP applied it but Core reads the answer as ${core.status}${core.reason ? ` (${core.reason})` : ""}`)
    case "rejected": return core.status === "failed_permanent" ? ok() : no(`ERP rejected it but Core would not dead-letter it: ${core.status}${core.reason ? ` (${core.reason})` : ""}`)
    case "held": return core.status === "pending" ? ok() : no(`ERP held it but Core reads the answer as ${core.status}`)
    case "not_sent": return core.status === "untouched" ? ok() : no(`ERP did not send it but the line carries an answer (${line.http_status})`)
    default: return no(`unknown state ${String((line as any).state)}`)
  }
}
