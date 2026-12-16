import crypto from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { FouladError } from "../errors"
import { currencyDecimals } from "../money-precision"
import { withLock } from "../onboarding/kv"
import { erpDocument, erpGatewayConfig, reconcileEvents, type ErpDocumentKind, type ErpGatewayConfig, type ErpSendOptions, type ReconcileFound, type ReconcileResult } from "./client"
import { erpBusinessOf } from "./business"
import { erpEligible } from "./outbox"

/**
 * Sales invoices and credit notes of a business, read from the ERP ledger (the system of record) through Core's own
 * ERP indexes. Core adds no accounting: it lists what its outbox sent (order.invoiced, order.returned, order.cancelled,
 * order.amended) and what the ERP feed published (invoice.issued, credit_note.issued), asks the ERP for each document's
 * current state (`reconcile`: document name, status, amount, outstanding) and keeps the ERP-issued PDFs.
 *
 * - Availability: only a business with an active ERP binding (flag on, test business, ledger `ready`). Anything else is a
 *   200 with `available: false, reason: "erp_not_active"`; never an error, never a number.
 * - Amounts are decimal strings taken from the ERP's answer, or from the stored feed event; otherwise null.
 * - PDFs: the ERP issues each document once per language and never again, so the first answer's bytes are stored in the
 *   private business-document store (foulad_payment_attachment) and recorded in foulad_erp_document with their SHA-256.
 */
export const INVOICE_STATUS = "beta" as const
export const INVOICE_KINDS = ["invoice", "credit_note"] as const
export const INVOICE_STATUSES = ["pending", "failed", "issued", "cancelled", "draft", "unknown"] as const
export const OUTBOX_INVOICE_TYPES = ["order.invoiced", "order.returned", "order.cancelled", "order.amended"] as const
const OUTBOX_KIND: Record<string, "invoice" | "credit_note"> = { "order.invoiced": "invoice", "order.amended": "invoice", "order.returned": "credit_note", "order.cancelled": "credit_note" }
export const FEED_INVOICE_TYPES = ["invoice.issued", "credit_note.issued"] as const
export const MAX_PDF_BYTES = 8 * 1024 * 1024
const SCAN_BATCH = 100
const MAX_SCAN_BATCHES = 5

const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export type InvoiceFilters = { status?: (typeof INVOICE_STATUSES)[number]; kind?: (typeof INVOICE_KINDS)[number]; from_date?: string; to_date?: string; limit?: number; cursor?: string }
type Deps = { env?: NodeJS.ProcessEnv; config?: ErpGatewayConfig | null; reconcile?: (cfg: ErpGatewayConfig, business: string, ids: string[]) => Promise<ReconcileResult>; send?: ErpSendOptions }

export const unavailable = (provisioningState: string) => ({ available: false as const, reason: "erp_not_active" as const, status: INVOICE_STATUS, provisioning_state: provisioningState, items: [] as any[], next_cursor: null, has_more: false })

/** The business's active ERP binding, or the explicit empty state. */
export async function invoiceBinding(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: true; erpBusinessId: string } | { ok: false; empty: ReturnType<typeof unavailable> }> {
  const biz = await erpBusinessOf(c, tenantId)
  const state = biz?.state ?? "none"
  // No ledger row: nothing to read (and no plan lookup). Otherwise the owner's gate and a ready ledger.
  if (!biz || biz.state !== "ready") return { ok: false, empty: unavailable(state) }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { ok: false, empty: unavailable(state) }
  return { ok: true, erpBusinessId: biz.erp_business_id }
}

/** A decimal string with the currency's decimals from a number the ERP (or a stored ERP event) returned. */
export function decimalString(v: unknown, currency: string | null): string | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null
  return v.toFixed(currency ? currencyDecimals(currency) : 3)
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url")
function parseCursor(s: string | undefined): [string, string, string] | null {
  if (!s) return null
  try {
    const v = JSON.parse(Buffer.from(s, "base64url").toString("utf8"))
    if (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "string" && x.length < 80) && /^\d{4}-\d{2}-\d{2}$/.test(v[0]) && !Number.isNaN(Date.parse(v[1]))) return v as [string, string, string]
  } catch { /* falls through */ }
  throw new FouladError("invalid_input", "Invalid cursor", { reason: "invalid_cursor" })
}

/** One page of candidate rows, newest first, from both indexes. Core-known filters are applied here. */
async function candidates(c: any, tenantId: string, f: InvoiceFilters, cur: [string, string, string] | null, take: number) {
  const where: string[] = []
  const args: any[] = [tenantId, OUTBOX_INVOICE_TYPES, tenantId, FEED_INVOICE_TYPES]
  if (f.kind) where.push("kind = ?"), args.push(f.kind)
  if (f.from_date) where.push("date >= ?"), args.push(f.from_date)
  if (f.to_date) where.push("date <= ?"), args.push(f.to_date)
  if (f.status === "pending") where.push("src = 'outbox' and ob_status in ('pending','sent')")
  else if (f.status === "failed") where.push("src = 'outbox' and ob_status = 'failed_permanent'")
  else if (f.status === "issued" || f.status === "cancelled" || f.status === "draft") where.push("(src = 'feed' or ob_status = 'applied')")
  if (cur) where.push("(date, ts, id) < (?, ?::timestamptz, ?)"), args.push(cur[0], cur[1], cur[2])
  const { rows } = await pg(c).raw(
    `select * from (select x.*, to_char(x.ts at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as ts_cur from (
       select 'outbox' as src, o.id, o.event_id, o.type, case when o.type in ('order.returned','order.cancelled') then 'credit_note' else 'invoice' end as kind,
              (o.payload->>'date') as date, o.created_at as ts, o.status as ob_status, o.payload, o.meta, o.applied_at, o.last_error_reason, o.erp_document,
              null::jsonb as data, false as feed_cancelled
         from foulad_erp_outbox o where o.tenant_id = ? and o.deleted_at is null and o.type = any(?) and (o.payload->>'date') ~ '^\\d{4}-\\d{2}-\\d{2}$'
       union all
       select 'feed', i.id, i.event_id, i.type, case when i.type = 'credit_note.issued' then 'credit_note' else 'invoice' end,
              (i.data->>'posting_date'), i.erp_timestamp, 'applied', null::jsonb, null::jsonb, null::timestamptz, null, i.data->>'document',
              i.data,
              exists (select 1 from foulad_erp_inbound x where x.tenant_id = i.tenant_id and x.entity_type = i.entity_type and x.entity_id = i.entity_id and x.type in ('invoice.cancelled','credit_note.cancelled') and x.status = 'applied' and x.deleted_at is null)
         from foulad_erp_inbound i where i.tenant_id = ? and i.deleted_at is null and i.status = 'applied' and i.type = any(?) and (i.data->>'posting_date') ~ '^\\d{4}-\\d{2}-\\d{2}$'
     ) x) u ${where.length ? "where " + where.join(" and ") : ""} order by date desc, ts desc, id desc limit ?`, [...args, take])
  return rows as any[]
}

type Archive = Record<string, Record<string, { sha256: string; size: number; document: string; stored_at: string }>>
async function archiveOf(c: any, tenantId: string, eventIds: string[]): Promise<Archive> {
  if (!eventIds.length) return {}
  const rows: any[] = await svc(c).listErpDocuments({ tenant_id: tenantId, event_id: eventIds }, { take: eventIds.length * 2 + 2 })
  const out: Archive = {}
  for (const r of rows) (out[r.event_id] ??= {})[r.language] = { sha256: r.sha256, size: r.size, document: r.document, stored_at: new Date(r.created_at).toISOString() }
  return out
}

/** The list item for one row, with the ERP's current state when it is known. */
export function itemOf(r: any, found: ReconcileFound | undefined, erpOk: boolean, archive: Archive[string] | undefined, fallbackCurrency: string | null) {
  const feed = r.src === "feed"
  const d = r.data ?? {}
  const currency = String((found?.currency ?? d.currency ?? r.meta?.core?.currency ?? fallbackCurrency ?? "") || "").toUpperCase() || null
  let status: (typeof INVOICE_STATUSES)[number]
  if (!feed && r.ob_status === "failed_permanent") status = "failed"
  else if (!feed && r.ob_status !== "applied") status = "pending"
  else if (found) status = found.cancelled === true || found.docstatus === 2 ? "cancelled" : found.docstatus === 1 ? "issued" : "draft"
  else if (feed) status = r.feed_cancelled ? "cancelled" : "issued"
  else status = "unknown"
  const amountNum = found ? found.amount : feed ? (typeof d.total === "number" ? d.total : null) : null
  const fromErp = !!found && found.amount !== null && found.amount !== undefined
  const languages = ["en", "ar"].map((l) => [l, archive?.[l] ? { stored: true, sha256: archive[l].sha256, size: archive[l].size, stored_at: archive[l].stored_at } : { stored: false }])
  return {
    id: r.id, event_id: r.event_id, source: feed ? "erp_feed" : "core_outbox", source_type: r.type, kind: r.kind, status, date: r.date,
    document: found?.document ?? r.erp_document ?? (feed ? d.document ?? null : null),
    order_id: feed ? null : r.payload?.order_id ?? found?.order_id ?? null,
    customer_name: feed ? (typeof d.customer === "string" ? d.customer : null) : typeof r.payload?.customer_name === "string" ? r.payload.customer_name : null,
    amount: decimalString(amountNum, currency), outstanding: decimalString(found ? found.outstanding : null, currency), currency_code: currency,
    amount_source: amountNum === null || amountNum === undefined ? null : fromErp ? "erp" : "stored_event",
    amended_from: found?.amended_from ?? (typeof d.amended_from === "string" ? d.amended_from : null),
    return_against: typeof d.return_against === "string" ? d.return_against : null,
    erp_state: found ? "ok" : erpOk ? "not_found" : "unavailable",
    sync: feed ? null : { outbox_status: r.ob_status, applied_at: r.applied_at ?? null, last_error_reason: r.last_error_reason ?? null },
    pdf: { downloadable: !feed && (status === "issued" || status === "cancelled" || status === "unknown") && r.ob_status === "applied", languages: Object.fromEntries(languages) },
  }
}

async function enrich(c: any, tenantId: string, erpBusinessId: string, rows: any[], deps: Deps) {
  const cfg = deps.config === undefined ? erpGatewayConfig(deps.env ?? process.env) : deps.config
  const ask = rows.filter((r) => r.src === "feed" || r.ob_status === "applied")
  let erp: { state: "ok" | "unavailable"; reason?: string } = { state: "ok" }
  let found: Record<string, ReconcileFound> = {}
  if (ask.length) {
    if (!cfg) erp = { state: "unavailable", reason: "not_configured" }
    else {
      const res = await (deps.reconcile ?? ((cf, b, ids) => reconcileEvents(cf, b, ids, deps.send)))(cfg, erpBusinessId, ask.map((r) => r.event_id))
      if (res.kind === "ok") found = res.found
      else erp = { state: "unavailable", reason: res.reason }
    }
  }
  const archive = await archiveOf(c, tenantId, rows.filter((r) => r.src === "outbox").map((r) => r.event_id))
  return { erp, found, archive }
}

/** finance.invoices.list: cursor-paged, newest first. ERP-state filters (issued, cancelled, draft, unknown) scan up to a bounded number of batches. */
export async function listInvoices(c: any, tenantId: string, f: InvoiceFilters = {}, deps: Deps = {}) {
  const b = await invoiceBinding(c, tenantId, deps.env)
  if (!b.ok) return b.empty
  const limit = Math.min(Math.max(f.limit ?? 25, 1), 100)
  let cur = parseCursor(f.cursor)
  const needsErp = f.status === "issued" || f.status === "cancelled" || f.status === "draft" || f.status === "unknown"
  const take = needsErp ? SCAN_BATCH : limit + 1
  const entries: { it: any; pos: [string, string, string] }[] = []
  let erpState: { state: "ok" | "unavailable"; reason?: string } = { state: "ok" }
  let exhausted = false
  for (let i = 0; i < MAX_SCAN_BATCHES && entries.length <= limit && !exhausted; i++) {
    const rows = await candidates(c, tenantId, f, cur, take)
    if (rows.length < take) exhausted = true
    if (!rows.length) break
    const { erp, found, archive } = await enrich(c, tenantId, b.erpBusinessId, rows, deps)
    if (erp.state === "unavailable") erpState = erp
    for (const r of rows) {
      cur = [r.date, r.ts_cur ?? new Date(r.ts).toISOString(), r.id]
      const it = itemOf(r, found[r.event_id], erp.state === "ok", archive[r.event_id], null)
      if (f.status && it.status !== f.status) continue
      entries.push({ it, pos: cur })
      if (entries.length > limit) break
    }
  }
  const page = entries.slice(0, limit)
  // The cursor names the last row handed back; a scan that stopped at its bound continues from where it stopped.
  const next = entries.length > limit ? page[page.length - 1]?.pos ?? cur : !exhausted ? cur : null
  const nextCursor = next ? b64(next) : null
  return { available: true as const, status: INVOICE_STATUS, items: page.map((e) => e.it), next_cursor: nextCursor, has_more: !!nextCursor, erp: erpState, filters: { status: f.status ?? null, kind: f.kind ?? null, from_date: f.from_date ?? null, to_date: f.to_date ?? null } }
}

async function rowById(c: any, tenantId: string, id: string) {
  const col = id.startsWith("erpi_") ? "feed" : id.startsWith("erpo_") ? "outbox" : null
  const byEvent = !col
  const outbox = col !== "feed" ? (await pg(c).raw(
    `select 'outbox' as src, o.id, o.event_id, o.type, case when o.type in ('order.returned','order.cancelled') then 'credit_note' else 'invoice' end as kind, (o.payload->>'date') as date, o.created_at as ts,
            o.status as ob_status, o.payload, o.meta, o.applied_at, o.last_error_reason, o.erp_document, null::jsonb as data, false as feed_cancelled
       from foulad_erp_outbox o where o.tenant_id = ? and o.deleted_at is null and o.type = any(?) and o.${byEvent ? "event_id" : "id"} = ? limit 1`, [tenantId, OUTBOX_INVOICE_TYPES, id])).rows : []
  if (outbox[0]) return outbox[0]
  if (col === "outbox") return null
  const feed = (await pg(c).raw(
    `select 'feed' as src, i.id, i.event_id, i.type, case when i.type = 'credit_note.issued' then 'credit_note' else 'invoice' end as kind, (i.data->>'posting_date') as date, i.erp_timestamp as ts, 'applied' as ob_status,
            null::jsonb as payload, null::jsonb as meta, null::timestamptz as applied_at, null as last_error_reason, i.data->>'document' as erp_document, i.data,
            exists (select 1 from foulad_erp_inbound x where x.tenant_id = i.tenant_id and x.entity_type = i.entity_type and x.entity_id = i.entity_id and x.type in ('invoice.cancelled','credit_note.cancelled') and x.status = 'applied' and x.deleted_at is null) as feed_cancelled
       from foulad_erp_inbound i where i.tenant_id = ? and i.deleted_at is null and i.type = any(?) and i.${byEvent ? "event_id" : "id"} = ? limit 1`, [tenantId, FEED_INVOICE_TYPES, id])).rows
  return feed[0] ?? null
}

/** finance.invoices.get: one invoice or credit note by Core id (outbox row id `erpo_…`, feed row id `erpi_…`, or the event id). */
export async function getInvoice(c: any, tenantId: string, id: string, deps: Deps = {}) {
  const b = await invoiceBinding(c, tenantId, deps.env)
  if (!b.ok) return { ...b.empty, invoice: null }
  const r = await rowById(c, tenantId, id)
  if (!r) throw new FouladError("not_found", "Invoice not found in this business")
  const { erp, found, archive } = await enrich(c, tenantId, b.erpBusinessId, [r], deps)
  return { available: true as const, status: INVOICE_STATUS, invoice: itemOf(r, found[r.event_id], erp.state === "ok", archive[r.event_id], null), erp }
}

/** finance.invoices.document_link: where an authorized person downloads the PDF; read-only, never issues a document. */
export async function invoiceDocumentLink(c: any, tenantId: string, tenantRef: string, id: string, language: "en" | "ar", deps: Deps = {}) {
  const g = await getInvoice(c, tenantId, id, deps)
  if (!g.available) return g
  const inv: any = g.invoice
  const arch = inv.pdf.languages[language]
  const base = `/sedra/app/businesses/${encodeURIComponent(tenantRef)}/finance/invoices/${encodeURIComponent(inv.id)}/document?language=${language}`
  return {
    available: true as const, status: INVOICE_STATUS, invoice_id: inv.id, language, document: inv.document, kind: inv.kind,
    downloadable: inv.pdf.downloadable, stored: arch.stored, sha256: arch.sha256 ?? null, size: arch.size ?? null,
    download: inv.pdf.downloadable ? { method: "GET", path: base, requires_session: true, content_type: "application/pdf", note: "Private: needs the signed-in person's session. The first download of a language asks the ERP to issue it (once); later ones serve Core's stored copy." } : null,
    reason: inv.pdf.downloadable ? null : inv.source === "erp_feed" ? "document_not_available_for_erp_issued" : "not_issued_yet",
  }
}

/** The stored copy, or null. */
export async function storedDocument(c: any, tenantId: string, eventId: string, kind: ErpDocumentKind, language: "en" | "ar") {
  const [d] = await svc(c).listErpDocuments({ tenant_id: tenantId, event_id: eventId, kind, language }, { take: 1 })
  if (!d) return null
  const [a] = await c.resolve(MERCHANT_PAYMENTS_MODULE).listPaymentAttachments({ id: d.storage_key, tenant_id: tenantId }, { take: 1 })
  if (!a) return null
  const body = Buffer.from(a.data_base64, "base64")
  // The authoritative copy must match its recorded hash; a corrupted copy is never served as the invoice.
  if (crypto.createHash("sha256").update(body).digest("hex") !== d.sha256) throw new FouladError("internal", "The stored document failed its integrity check", { reason: "document_integrity" })
  return { document: d.document as string, sha256: d.sha256 as string, size: d.size as number, body, filename: `${String(d.document).replace(/[^\w.\-]/g, "_")}-${language}.pdf` }
}

/**
 * The PDF of one invoice or credit note: Core's stored copy, else issued once by the ERP and stored. Serialized per
 * document and language so two first requests never race the ERP's issue-once rule.
 * `already_issued` with no stored copy -> 409 `document_issued_elsewhere` with the ERP's recorded hash (ERP request: a re-download endpoint).
 */
export async function invoiceDocument(c: any, tenantId: string, id: string, language: "en" | "ar", actorId: string | null, deps: Deps = {}) {
  const b = await invoiceBinding(c, tenantId, deps.env)
  if (!b.ok) throw new FouladError("not_found", "No ERP ledger is active for this business", { reason: "erp_not_active" })
  const r = await rowById(c, tenantId, id)
  if (!r) throw new FouladError("not_found", "Invoice not found in this business")
  if (r.src === "feed") throw new FouladError("conflict", "This document was issued in the ledger itself; its PDF is not available through Sedra yet", { reason: "document_not_available_for_erp_issued" })
  if (r.ob_status !== "applied") throw new FouladError("conflict", "This invoice has not reached the ledger yet", { reason: "not_issued_yet" })
  const kind: ErpDocumentKind = r.kind
  const hit = await storedDocument(c, tenantId, r.event_id, kind, language)
  if (hit) return hit
  return withLock(c, `erp-doc:${tenantId}:${r.event_id}:${kind}:${language}`, async () => {
    const again = await storedDocument(c, tenantId, r.event_id, kind, language)
    if (again) return again
    const cfg = deps.config === undefined ? erpGatewayConfig(deps.env ?? process.env) : deps.config
    if (!cfg) throw new FouladError("unavailable", "The accounting service is not reachable right now", { reason: "erp_unavailable" })
    const res = await erpDocument(cfg, b.erpBusinessId, r.event_id, kind, language, deps.send)
    if (res.kind === "issued") {
      if (res.size > MAX_PDF_BYTES) throw new FouladError("internal", "The issued document is larger than Core stores", { reason: "document_too_large" })
      return storeIssued(c, tenantId, r.event_id, kind, language, res, actorId)
    }
    if (res.kind === "already_issued") {
      // Self-heal: bytes with the recorded hash may already be in the private store (a crash between the two writes).
      const [orphan] = await c.resolve(MERCHANT_PAYMENTS_MODULE).listPaymentAttachments({ tenant_id: tenantId, sha256: res.sha256 }, { take: 1 })
      if (orphan) {
        await svc(c).createErpDocuments({ tenant_id: tenantId, event_id: r.event_id, kind, language, document: res.document || r.erp_document || r.event_id, storage_key: orphan.id, sha256: res.sha256, size: orphan.size, issued_at: res.issued_at ? new Date(res.issued_at) : null, stored_by: actorId })
        const healed = await storedDocument(c, tenantId, r.event_id, kind, language)
        if (healed) return healed
      }
      throw new FouladError("conflict", "The ERP already issued this document and Core holds no copy", { reason: "document_issued_elsewhere", sha256: res.sha256, document: res.document, language, issued_at: res.issued_at })
    }
    if (res.kind === "not_found") throw new FouladError("not_found", "The ledger has no submitted document for this invoice", { reason: "erp_document_not_found" })
    if (res.kind === "invalid") throw new FouladError("conflict", "The ledger refused to issue this document", { reason: "erp_document_invalid" })
    throw new FouladError("unavailable", "The accounting service could not issue the document; try again", { reason: res.reason })
  })
}

async function storeIssued(c: any, tenantId: string, eventId: string, kind: ErpDocumentKind, language: "en" | "ar", res: { document: string; sha256: string; size: number; pdf: Buffer }, actorId: string | null) {
  const att = await c.resolve(MERCHANT_PAYMENTS_MODULE).createPaymentAttachments({ tenant_id: tenantId, content_type: "application/pdf", size: res.size, filename: `${res.document}-${language}.pdf`.slice(0, 120), sha256: res.sha256, data_base64: res.pdf.toString("base64"), uploaded_by: actorId ?? "system" })
  try {
    await svc(c).createErpDocuments({ tenant_id: tenantId, event_id: eventId, kind, language, document: res.document, storage_key: att.id, sha256: res.sha256, size: res.size, issued_at: new Date(), stored_by: actorId })
  } catch {
    // Retry once; if the archive row still cannot be written, the bytes stay in the private store and are re-linked by hash on the next request.
    await svc(c).createErpDocuments({ tenant_id: tenantId, event_id: eventId, kind, language, document: res.document, storage_key: att.id, sha256: res.sha256, size: res.size, issued_at: new Date(), stored_by: actorId })
  }
  return { document: res.document, sha256: res.sha256, size: res.size, body: res.pdf, filename: `${res.document.replace(/[^\w.\-]/g, "_")}-${language}.pdf` }
}
