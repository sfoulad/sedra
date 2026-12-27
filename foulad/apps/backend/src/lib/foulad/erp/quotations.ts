import crypto from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { TENANT_MODULE } from "../../../modules/tenant"
import { FouladError } from "../errors"
import { withLock } from "../onboarding/kv"
import { TenantScope } from "../scope"
import { erpGatewayConfig, erpQuotationDocument, reconcileQuotations, siteStatus, type ErpGatewayConfig, type ErpQuotationState, type ErpSendOptions } from "./client"
import { erpBusinessOf } from "./business"
import { localDate } from "./events"
import { emitCustomerMaster, emitProductMaster, tenantOfCustomer } from "./master"
import { enqueueErpEvent, erpEligible, type ErpActor } from "./outbox"
import { quotationContractViolation, type QuotationEventType } from "./quotation-contract"

/**
 * Quotations (finance.quotations.*), a thin wrapper over ERPNext's Quotation (contract: docs/contracts/erp-quotations.md,
 * ERP side: the sedra-erp quotations proposal, events quotation.upserted / sent / lost / converted).
 *
 * ERP is the engine and the system of record. Core builds NO quotation number, line amount, subtotal, VAT or grand total:
 * the events carry only what the merchant typed (customer, lines with quantity and unit price, dates, notes), ERP numbers
 * the quotation and computes the totals, and every amount Core shows is a decimal string ERP returned (stored on the
 * outbox row as `meta.erp_result`, or read live with `reconcile`). No model: the outbox is the index (rows of one quotation
 * share `source_id`, the Sedra quotation id).
 *
 * Availability, in this order: (1) an active ERP binding (flag on, test business, ledger ready), else
 * `reason: "erp_not_active"`; (2) ERP supports quotations (status `capabilities` has `quotations.v1`), else
 * `reason: "erp_capability_missing"`. Reads then answer 200 with the empty state; writes answer 409 with the same reason.
 * When ERP's status cannot be read, support is inferred from the outbox: a quotation event that ERP refused as an unknown
 * event type (422 `invalid`, Core having validated it itself) marks the business `erp_capability_missing` until ERP reports the capability.
 *
 * Lifecycle: draft (upserted, version-gated) -> sent (ERP submits: number and totals final) -> converted (linked to a Sedra
 * order; the invoice is the order's own `order.invoiced`, never a second one) | lost. A sent quotation is frozen.
 */
export const QUOTE_STATUS = "beta" as const
export const QUOTE_CAPABILITY = "quotations.v1"
export const QUOTE_TYPES: readonly QuotationEventType[] = ["quotation.upserted", "quotation.sent", "quotation.lost", "quotation.converted"]
export const QUOTE_STATES = ["pending", "failed", "draft", "sent", "converted", "lost", "expired", "cancelled", "unknown"] as const
export type QuoteState = (typeof QUOTE_STATES)[number]
export const QUOTE_LANGUAGES = ["en", "ar"] as const
export const MAX_PDF_BYTES = 8 * 1024 * 1024
const SCAN_BATCH = 100
const MAX_SCAN_BATCHES = 5
const STATUS_TTL_MS = 60_000

const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export type QuoteDeps = {
  env?: NodeJS.ProcessEnv
  config?: ErpGatewayConfig | null
  send?: ErpSendOptions
  /** Test seams: ERP status, live quotation state and the once-only PDF call. */
  status?: (cfg: ErpGatewayConfig, business: string) => ReturnType<typeof siteStatus>
  reconcile?: (cfg: ErpGatewayConfig, business: string, ids: string[]) => ReturnType<typeof reconcileQuotations>
  document?: (cfg: ErpGatewayConfig, business: string, id: string, language: "en" | "ar") => ReturnType<typeof erpQuotationDocument>
  now?: () => Date
  newId?: () => string
}
export type QuoteCtx = { container: any; tenantId: string; actor: { type: string; id: string }; requestId?: string | null }

export const quoteActor = (ctx: QuoteCtx): ErpActor => ({ type: ctx.actor.type === "user" ? "user" : ctx.actor.type === "api_client" ? "ai" : "system", id: ctx.actor.id || null, correlation_id: ctx.requestId ?? null })

/* ------------------------------------------------------------------ availability */

export const unavailable = (reason: "erp_not_active" | "erp_capability_missing", provisioningState: string) => ({
  available: false as const, reason, status: QUOTE_STATUS, provisioning_state: provisioningState, items: [] as any[], next_cursor: null as string | null, has_more: false,
})

type Binding = { ok: true; erpBusinessId: string; provisioning: string } | { ok: false; reason: "erp_not_active"; provisioning: string }

/** The business's active ERP binding (same rule as every ERP-backed read: flag on, test business, ledger ready). */
export async function quoteBinding(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env): Promise<Binding> {
  const biz = await erpBusinessOf(c, tenantId)
  const state = biz?.state ?? "none"
  if (!biz || biz.state !== "ready") return { ok: false, reason: "erp_not_active", provisioning: state }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { ok: false, reason: "erp_not_active", provisioning: state }
  return { ok: true, erpBusinessId: biz.erp_business_id, provisioning: state }
}

const statusCache = new Map<string, { at: number; supported: boolean | null }>()
export const resetQuoteSupportCache = () => statusCache.clear()

/** Quotation events that ERP refused as an unknown event type: 422 `invalid` (Core validates its own events, so "invalid" means ERP does not know the type). */
async function refusedAsUnknownType(c: any, tenantId: string) {
  const { rows } = await pg(c).raw(
    `select 1 from foulad_erp_outbox where tenant_id = ? and deleted_at is null and type = any(?) and status = 'failed_permanent' and (last_error_reason = 'http_422:invalid' or last_error_reason like 'http_422:invalid:%') limit 1`, [tenantId, QUOTE_TYPES])
  return rows.length > 0
}

/** Does this business's ERP support quotations? `true`/`false` from its status, else from the outbox, else `null` (unknown: writes queue and the outbox settles it). */
export async function quoteSupport(c: any, tenantId: string, erpBusinessId: string, deps: QuoteDeps = {}): Promise<boolean | null> {
  const now = (deps.now?.() ?? new Date()).getTime()
  const hit = statusCache.get(erpBusinessId)
  if (hit && now - hit.at < STATUS_TTL_MS) return hit.supported
  const cfg = deps.config === undefined ? erpGatewayConfig(deps.env ?? process.env) : deps.config
  let supported: boolean | null = null
  if (cfg) {
    const s = await (deps.status ?? ((cf, b) => siteStatus(cf, b, deps.send)))(cfg, erpBusinessId)
    if (s.kind === "ok") supported = s.status.capabilities?.includes(QUOTE_CAPABILITY) === true || s.status.event_types?.includes("quotation.upserted") === true
  }
  // Status unreadable: an unknown-type refusal in the outbox says ERP does not support it. A readable status always wins.
  if (supported === null && (await refusedAsUnknownType(c, tenantId))) supported = false
  if (supported !== null || cfg) statusCache.set(erpBusinessId, { at: now, supported })
  return supported
}

type Gate = { ok: true; erpBusinessId: string } | { ok: false; reason: "erp_not_active" | "erp_capability_missing"; provisioning: string }

export async function quoteGate(c: any, tenantId: string, deps: QuoteDeps = {}): Promise<Gate> {
  const b = await quoteBinding(c, tenantId, deps.env)
  if (!b.ok) return { ok: false, reason: b.reason, provisioning: b.provisioning }
  if ((await quoteSupport(c, tenantId, b.erpBusinessId, deps)) === false) return { ok: false, reason: "erp_capability_missing", provisioning: b.provisioning }
  return { ok: true, erpBusinessId: b.erpBusinessId }
}

/** Writes refuse with 409 and the reason (never queue for a business without the engine). */
async function writeGate(c: any, tenantId: string, deps: QuoteDeps) {
  const g = await quoteGate(c, tenantId, deps)
  if (g.ok) return g
  throw new FouladError("conflict", g.reason === "erp_capability_missing" ? "The ERP service does not support quotations yet" : "Accounting (ERP) is not active for this business", { reason: g.reason, status: QUOTE_STATUS })
}

/* ------------------------------------------------------------------ ids and money */

export const newQuotationId = () => `quo_${crypto.randomBytes(10).toString("hex")}`
const QID_RE = /^quo_[a-f0-9]{20}$/
export const upsertEventId = (id: string, version: number) => `${id}:v${version}`
export const sentEventId = (id: string, version: number) => `${id}:sent:v${version}`
export const lostEventId = (id: string) => `${id}:lost`
export const convertedEventId = (id: string) => `${id}:converted`

const DEC = /^\d{1,9}(\.\d{1,3})?$/
/** A typed amount (decimal string or number) as the number ERP takes; more than 3 decimals is refused, never rounded. */
export function typedMoney(v: unknown, what: string, opts: { zero?: boolean } = {}): number {
  const s = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : ""
  if (!DEC.test(s)) throw new FouladError("invalid_input", `${what}: use a decimal with at most 3 places`, { reason: "invalid_amount", field: what })
  const n = Number(s)
  if (n < 0 || (n === 0 && !opts.zero)) throw new FouladError("invalid_input", `${what}: must be ${opts.zero ? "zero or more" : "more than zero"}`, { reason: "invalid_amount", field: what })
  return n
}

export type QuoteLineInput =
  | { variant_id: string; qty: number | string; price: number | string }
  | { description: string; qty: number | string; price: number | string; tax_class?: "standard" | "zero" | "exempt" }
export type QuoteInput = { id?: string; customer_id?: string; customer_name?: string; date?: string; valid_until: string; lines: QuoteLineInput[]; notes?: string | null }

/* ------------------------------------------------------------------ reading the index */

type Row = any

async function rowsOf(c: any, tenantId: string, ids: string[]): Promise<Map<string, Row[]>> {
  const out = new Map<string, Row[]>()
  if (!ids.length) return out
  const rows: Row[] = await svc(c).listErpOutboxEvents({ tenant_id: tenantId, source_id: ids, type: [...QUOTE_TYPES] }, { take: ids.length * 40 + 40, order: { created_at: "ASC" } })
  for (const r of rows) {
    const k = String(r.source_id)
    if (!out.has(k)) out.set(k, [])
    out.get(k)!.push(r)
  }
  return out
}

const byType = (rows: Row[], t: QuotationEventType) => rows.filter((r) => r.type === t)
const latest = (rows: Row[]) => rows[rows.length - 1] ?? null
const upsertsOf = (rows: Row[]) => byType(rows, "quotation.upserted").sort((a, b) => Number(a.payload?.version ?? 0) - Number(b.payload?.version ?? 0))

/** The newest ERP answer Core stored for this quotation (the last applied event's `erp_result`). */
function storedErpState(rows: Row[]): ErpQuotationState | null {
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].status === "applied" && rows[i].meta?.erp_result) return rows[i].meta.erp_result as ErpQuotationState
  return null
}

/** The request the person typed, from the newest upsert (quantities and unit prices as typed; never an amount Core computed). */
function draftOf(rows: Row[]) {
  const u = latest(upsertsOf(rows))
  return u?.payload ?? null
}

/**
 * The view of one quotation: ERP's figures when known (live from `reconcile`, else the stored answer), the typed draft otherwise.
 * `status` is the ERP status once ERP has answered; `pending` says which event is still on its way; `failed` when an event was refused.
 */
export function viewOf(id: string, rows: Row[], live: ErpQuotationState | null | undefined, liveOk: boolean) {
  const draft = draftOf(rows)
  const stored = storedErpState(rows)
  const erp = live ?? stored
  const source: "erp" | "stored_event" | null = live ? "erp" : stored ? "stored_event" : null
  const failedRow = rows.find((r) => r.status === "failed_permanent")
  const open = rows.filter((r) => r.status === "pending" || r.status === "sent")
  const pendingRow = latest(open)
  let status: QuoteState
  if (erp) status = erp.status
  else if (failedRow && !open.length) status = "failed"
  else status = rows.length ? "pending" : "unknown"
  if (failedRow && erp && failedRow.type === "quotation.upserted" && !open.length && Number(failedRow.payload?.version) > Number(erp.version)) status = "failed"
  const walkin = draft && draft.walkin_key
  const amounts = erp ? { currency: erp.currency, net_total: erp.net_total, vat_total: erp.vat_total, grand_total: erp.grand_total } : { currency: null, net_total: null, vat_total: null, grand_total: null }
  return {
    id, status, document: erp?.document ?? null, version: erp?.version ?? (Number(draft?.version ?? 0) || null),
    customer: { customer_id: draft?.customer_id ?? null, name: typeof draft?.customer_name === "string" ? draft.customer_name : null, walk_in: !!walkin },
    date: erp?.date ?? draft?.date ?? null, valid_until: erp?.valid_until ?? draft?.valid_until ?? null, notes: draft?.notes ?? null,
    ...amounts, amount_source: erp ? source : null,
    lines: erp ? erp.lines : (draft?.lines ?? []).map((l: any) => ({ sku: l.sku ?? null, description: l.description ?? null, qty: String(l.qty), price: Number(l.price).toFixed(3), amount: null })),
    taxes: erp?.taxes ?? [], order_id: erp?.order_id ?? rows.find((r) => r.type === "quotation.converted")?.payload?.order_id ?? null, invoice: erp?.invoice ?? null,
    erp_state: live ? "ok" : stored ? (liveOk ? "not_found" : "stored") : pendingRow ? "pending" : liveOk ? "not_found" : "unavailable",
    pending: pendingRow ? { type: pendingRow.type, event_id: pendingRow.event_id } : null,
    sync: { events: rows.length, applied: rows.filter((r) => r.status === "applied").length, pending: open.length, failed: rows.filter((r) => r.status === "failed_permanent").length, last_error_reason: failedRow?.last_error_reason ?? rows.find((r) => r.last_error_reason)?.last_error_reason ?? null },
    created_at: rows[0]?.created_at ?? null, updated_at: latest(rows)?.created_at ?? null,
    pdf: { downloadable: !!erp && ["sent", "converted", "lost", "expired"].includes(erp.status), languages: Object.fromEntries(QUOTE_LANGUAGES.map((l) => [l, { stored: !!pdfStore(rows)?.[l] }])) },
  }
}

const pdfStore = (rows: Row[]): Record<string, { attachment_id: string; sha256: string; size: number; document: string }> | null =>
  byType(rows, "quotation.sent").find((r) => r.meta?.erp_pdf)?.meta.erp_pdf ?? null

async function liveStates(c: any, tenantId: string, erpBusinessId: string, ids: string[], deps: QuoteDeps) {
  const cfg = deps.config === undefined ? erpGatewayConfig(deps.env ?? process.env) : deps.config
  if (!ids.length) return { ok: true, states: {} as Record<string, ErpQuotationState> }
  if (!cfg) return { ok: false, states: {} as Record<string, ErpQuotationState> }
  const res = await (deps.reconcile ?? ((cf, b, q) => reconcileQuotations(cf, b, q, deps.send)))(cfg, erpBusinessId, ids)
  return res.kind === "ok" ? { ok: true, states: res.quotations } : { ok: false, states: {} as Record<string, ErpQuotationState> }
}

/* ------------------------------------------------------------------ reads */

export type QuoteFilters = { status?: QuoteState; customer_id?: string; limit?: number; cursor?: string }

function parseCursor(s?: string): [string, string] | null {
  if (!s) return null
  try {
    const v = JSON.parse(Buffer.from(s, "base64url").toString("utf8"))
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && !Number.isNaN(Date.parse(v[0])) && typeof v[1] === "string" && QID_RE.test(v[1])) return v as [string, string]
  } catch { /* falls through */ }
  throw new FouladError("invalid_input", "Invalid cursor", { reason: "invalid_cursor" })
}

/** finance.quotations.list: quotations newest activity first. Empty state with a reason when ERP is not active or lacks quotations. */
export async function listQuotations(c: any, tenantId: string, f: QuoteFilters = {}, deps: QuoteDeps = {}) {
  const g = await quoteGate(c, tenantId, deps)
  if (!g.ok) return unavailable(g.reason, g.provisioning)
  const limit = Math.min(Math.max(f.limit ?? 25, 1), 100)
  let cur = parseCursor(f.cursor)
  const entries: { v: any; pos: [string, string] }[] = []
  let erp: { state: "ok" | "unavailable" } = { state: "ok" }
  let exhausted = false
  for (let i = 0; i < MAX_SCAN_BATCHES && entries.length <= limit && !exhausted; i++) {
    const args: any[] = [tenantId, QUOTE_TYPES]
    let where = ""
    if (cur) { where = "having (max(created_at), source_id) < (?::timestamptz, ?)"; args.push(cur[0], cur[1]) }
    const { rows: heads } = await pg(c).raw(
      `select source_id as id, to_char(max(created_at) at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from foulad_erp_outbox
        where tenant_id = ? and deleted_at is null and type = any(?) and source_id ~ '^quo_[a-f0-9]{20}$' group by source_id ${where} order by max(created_at) desc, source_id desc limit ?`, [...args, SCAN_BATCH])
    if (heads.length < SCAN_BATCH) exhausted = true
    if (!heads.length) break
    const ids = heads.map((h: any) => h.id)
    const rows = await rowsOf(c, tenantId, ids)
    const live = await liveStates(c, tenantId, g.erpBusinessId, ids.filter((id: string) => rows.get(id)?.some((r) => r.status === "applied")), deps)
    if (!live.ok) erp = { state: "unavailable" }
    for (const h of heads) {
      cur = [h.at, h.id]
      const v = viewOf(h.id, rows.get(h.id) ?? [], live.states[h.id], live.ok)
      if (f.status && v.status !== f.status) continue
      if (f.customer_id && v.customer.customer_id !== f.customer_id) continue
      entries.push({ v, pos: cur })
      if (entries.length > limit) break
    }
  }
  const page = entries.slice(0, limit)
  const next = entries.length > limit ? page[page.length - 1]?.pos ?? cur : !exhausted ? cur : null
  const next_cursor = next ? Buffer.from(JSON.stringify(next), "utf8").toString("base64url") : null
  return { available: true as const, status: QUOTE_STATUS, items: page.map((e) => e.v), next_cursor, has_more: !!next_cursor, erp, filters: { status: f.status ?? null, customer_id: f.customer_id ?? null } }
}

async function loadRows(c: any, tenantId: string, id: string) {
  if (!QID_RE.test(id)) throw new FouladError("not_found", "Quotation not found")
  const rows = (await rowsOf(c, tenantId, [id])).get(id) ?? []
  if (!rows.length) throw new FouladError("not_found", "Quotation not found")
  return rows
}

/** The draft `send` would send: the newest upsert, which ERP's answer may not reflect yet. Read from Core only. */
export async function latestDraft(c: any, tenantId: string, id: string) {
  const u = latest(upsertsOf(await loadRows(c, tenantId, id)))
  return u ? { event_id: String(u.event_id), version: Number(u.payload?.version), draft: u.payload as any } : null
}

/** finance.quotations.get: one quotation with ERP's current state when ERP can be reached, else the stored answer. */
export async function getQuotation(c: any, tenantId: string, id: string, deps: QuoteDeps = {}) {
  const g = await quoteGate(c, tenantId, deps)
  if (!g.ok) return { available: false as const, reason: g.reason, status: QUOTE_STATUS, provisioning_state: g.provisioning, quotation: null }
  const rows = await loadRows(c, tenantId, id)
  const live = await liveStates(c, tenantId, g.erpBusinessId, rows.some((r) => r.status === "applied") ? [id] : [], deps)
  return { available: true as const, status: QUOTE_STATUS, quotation: viewOf(id, rows, live.states[id], live.ok), events: rows.map((r) => ({ event_id: r.event_id, type: r.type, status: r.status, erp_document: r.erp_document ?? null, last_error_reason: r.last_error_reason ?? null })) }
}

/* ------------------------------------------------------------------ writes */

const todayIn = (tz: string, now: Date) => localDate(now, tz)

async function buildLines(c: any, tenantId: string, lines: QuoteLineInput[], env: NodeJS.ProcessEnv) {
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 200) throw new FouladError("invalid_input", "A quotation needs 1 to 200 lines", { reason: "invalid_lines" })
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const out: any[] = []
  const productIds = new Set<string>()
  for (const [i, l] of lines.entries()) {
    const qty = typedMoney((l as any).qty, `lines[${i}].qty`)
    const price = typedMoney((l as any).price, `lines[${i}].price`, { zero: true })
    if (qty > 1_000_000) throw new FouladError("invalid_input", `lines[${i}].qty: too large`, { reason: "invalid_amount", field: `lines[${i}].qty` })
    const variantId = (l as any).variant_id
    const description = (l as any).description
    if ((variantId == null) === (description == null)) throw new FouladError("invalid_input", `lines[${i}]: give either variant_id or description`, { reason: "invalid_lines", field: `lines[${i}]` })
    if (variantId != null) {
      if ((l as any).tax_class !== undefined) throw new FouladError("invalid_input", `lines[${i}]: a product line takes its VAT class from the product`, { reason: "invalid_lines", field: `lines[${i}]` })
      const { data: [v] } = await query.graph({ entity: "product_variant", fields: ["id", "sku", "product_id"], filters: { id: String(variantId) } })
      // A product of another business is reported as not found, exactly like a missing one (no cross-tenant probing).
      if (!v || (await TenantScope.tenantOfProduct(c, v.product_id)) !== tenantId) throw new FouladError("not_found", `lines[${i}]: product not found`, { reason: "product_not_found", field: `lines[${i}]` })
      const sku = String(v.sku || v.id)
      productIds.add(String(v.product_id))
      out.push({ sku, qty, price })
    } else {
      out.push({ description: String(description).trim(), qty, price, ...((l as any).tax_class ? { tax_class: (l as any).tax_class } : {}) })
    }
  }
  return { lines: out, productIds: [...productIds] }
}

/** Master data the quotation's lines and customer need in ERP first (sent only once the quotation itself is valid). Returns the event ids to wait for. */
async function ensureMaster(c: any, tenantId: string, productIds: string[], customerId: string | null, env: NodeJS.ProcessEnv) {
  const deps = new Set<string>()
  const add = (r: any) => { for (const x of Array.isArray(r) ? r : [r]) if (x && "row" in x && x.row?.status !== "failed_permanent") deps.add(x.row.event_id) }
  if (customerId) add(await emitCustomerMaster(c, customerId, { env, tenantId, requireLedger: false }))
  for (const pid of productIds) add(await emitProductMaster(c, pid, { env, requireLedger: false }))
  return [...deps]
}

async function customerOf(c: any, tenantId: string, quoteId: string, input: { customer_id?: string; customer_name?: string }) {
  const hasC = typeof input.customer_id === "string" && input.customer_id !== ""
  const hasN = typeof input.customer_name === "string" && input.customer_name.trim() !== ""
  if (hasC === false && hasN === false) throw new FouladError("invalid_input", "Give a customer_id or a customer_name", { reason: "customer_required" })
  if (hasC) {
    if ((await tenantOfCustomer(c, input.customer_id!)) !== tenantId) throw new FouladError("not_found", "Customer not found", { reason: "customer_not_found" })
    return { party: { customer_id: input.customer_id! } }
  }
  // A prospect without a customer record: one ERP customer per quotation, named as typed.
  return { party: { walkin_key: `walkin_${quoteId}`, customer_name: input.customer_name!.trim().slice(0, 140) } }
}

const lastLive = (rows: Row[]) => [...rows].reverse().find((r) => r.status !== "failed_permanent")

/** A quotation can be edited only while it is a draft in ERP and no send, loss or conversion is on its way. */
function assertEditable(id: string, rows: Row[]) {
  const erp = storedErpState(rows)
  const moved = rows.some((r) => r.type !== "quotation.upserted" && r.status !== "failed_permanent")
  if (moved || (erp && erp.status !== "draft")) throw new FouladError("conflict", "A quotation that was sent can no longer be edited", { reason: "quotation_not_editable", quotation_id: id })
}

/** finance.quotations.save: creates a draft (no id) or updates it (id) as the next version. ERP computes the totals; the answer says `pending` until ERP has applied the event. */
export async function saveQuotation(ctx: QuoteCtx, input: QuoteInput, deps: QuoteDeps = {}) {
  const c = ctx.container, env = deps.env ?? process.env
  await writeGate(c, ctx.tenantId, deps)
  const tenant = (await c.resolve(TENANT_MODULE).listTenants({ id: ctx.tenantId }, { take: 1 }))[0]
  if (String(tenant?.default_currency_code ?? "bhd").toLowerCase() !== "bhd") throw new FouladError("conflict", "The ERP ledger is in BHD only", { reason: "unsupported_currency" })
  const id = input.id ?? (deps.newId ?? newQuotationId)()
  const existing = input.id ? await loadRows(c, ctx.tenantId, input.id) : []
  if (input.id) assertEditable(id, existing)
  const now = deps.now?.() ?? new Date()
  const date = input.date ?? todayIn(tenant?.timezone ?? "Asia/Bahrain", now)
  const party = await customerOf(c, ctx.tenantId, id, input)
  const built = await buildLines(c, ctx.tenantId, input.lines, env)
  const notes = input.notes == null ? null : String(input.notes).trim() || null
  // Validate the whole event first: nothing (not even master data) is queued for a quotation ERP would refuse.
  const probe = { type: "quotation.upserted", event_id: upsertEventId(id, 1), quotation_id: id, version: 1, ...party.party, date, valid_until: input.valid_until, lines: built.lines, notes }
  const bad = quotationContractViolation(probe)
  if (bad) throw new FouladError("invalid_input", `Invalid quotation: ${bad}`, { reason: "invalid_quotation", detail: bad.split(":")[0] })
  const masterDeps = await ensureMaster(c, ctx.tenantId, built.productIds, "customer_id" in party.party ? party.party.customer_id ?? null : null, env)
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = input.id ? await loadRows(c, ctx.tenantId, id) : []
    const version = Math.max(0, ...upsertsOf(rows).map((r) => Number(r.payload?.version ?? 0))) + 1
    const prev = lastLive(rows)
    const event = { type: "quotation.upserted", event_id: upsertEventId(id, version), quotation_id: id, version, ...party.party, date, valid_until: input.valid_until, lines: built.lines, notes }
    const violation = quotationContractViolation(event)
    if (violation) throw new FouladError("invalid_input", `Invalid quotation: ${violation}`, { reason: "invalid_quotation", detail: violation.split(":")[0] })
    const r = await enqueueErpEvent(c, { tenantId: ctx.tenantId, type: "quotation.upserted", eventId: event.event_id, sourceId: id, event, actor: quoteActor(ctx), dependsOn: [...new Set([...masterDeps, ...(prev ? [prev.event_id] : [])])] }, env)
    // This version is already held, sent or applied with other content: take the next version, never rewrite it.
    if (r.status === "refused") continue
    if (r.status === "skipped") throw new FouladError("conflict", "Accounting (ERP) is not active for this business", { reason: "erp_not_active" })
    if (r.status === "exists") continue
    return { available: true as const, status: QUOTE_STATUS, quotation: viewOf(id, [...rows, r.row], null, false), event_id: event.event_id }
  }
  throw new FouladError("conflict", "The quotation was changed meanwhile; try again", { reason: "version_conflict", quotation_id: id })
}

/** Sends nothing to the customer: "sent" is ERP's submit (the number and totals become final) and unlocks the PDF. */
/** `reviewed` (an approved send) is the draft the approver saw; a quote saved since then is not sent. */
export async function sendQuotation(ctx: QuoteCtx, id: string, deps: QuoteDeps = {}, reviewed?: { event_id: string }) {
  const c = ctx.container, env = deps.env ?? process.env
  await writeGate(c, ctx.tenantId, deps)
  const rows = await loadRows(c, ctx.tenantId, id)
  const ups = upsertsOf(rows)
  const upsert = ups[ups.length - 1]
  if (reviewed && String(upsert?.event_id) !== reviewed.event_id) throw new FouladError("conflict", "What you reviewed has changed since this was requested. Nothing was changed; ask for a new approval.", { reason: "changed_since_request" })
  if (!upsert || upsert.status === "failed_permanent") throw new FouladError("conflict", "The quotation draft was not accepted by ERP; fix it first", { reason: "quotation_failed", quotation_id: id })
  const erp = storedErpState(rows)
  if (rows.some((r) => r.type === "quotation.lost" && r.status !== "failed_permanent") || (erp && ["lost", "converted", "cancelled", "expired"].includes(erp.status))) throw new FouladError("conflict", "This quotation can no longer be sent", { reason: "quotation_not_sendable", quotation_id: id })
  const version = Number(upsert.payload.version)
  const event = { type: "quotation.sent", event_id: sentEventId(id, version), quotation_id: id, version }
  const r = await enqueueErpEvent(c, { tenantId: ctx.tenantId, type: "quotation.sent", eventId: event.event_id, sourceId: id, event, actor: quoteActor(ctx), dependsOn: [upsert.event_id] }, env)
  if (r.status === "refused") throw reusedEventId()
  if (r.status === "skipped") throw new FouladError("conflict", "Accounting (ERP) is not active for this business", { reason: "erp_not_active" })
  return { available: true as const, status: QUOTE_STATUS, quotation: viewOf(id, [...rows.filter((x) => x.event_id !== r.row.event_id), r.row], null, false), event_id: event.event_id, idempotent_replay: r.status === "exists" }
}

/** The event id of this quotation step already stands with other content (a different reason or order): the stored row is never rewritten. */
const reusedEventId = () => new FouladError("idempotency_conflict", "This quotation step was already recorded with different content", { reason: "event_id_reused_with_different_payload" })

export async function markQuotationLost(ctx: QuoteCtx, id: string, reason: string | null | undefined, deps: QuoteDeps = {}) {
  const c = ctx.container, env = deps.env ?? process.env
  await writeGate(c, ctx.tenantId, deps)
  const rows = await loadRows(c, ctx.tenantId, id)
  const sent = byType(rows, "quotation.sent").filter((r) => r.status !== "failed_permanent")
  if (!sent.length) throw new FouladError("conflict", "Only a sent quotation can be marked lost", { reason: "quotation_not_sent", quotation_id: id })
  const erp = storedErpState(rows)
  if (rows.some((r) => r.type === "quotation.converted" && r.status !== "failed_permanent") || (erp && erp.status === "converted")) throw new FouladError("conflict", "A converted quotation cannot be marked lost", { reason: "quotation_converted", quotation_id: id })
  const event: Record<string, unknown> = { type: "quotation.lost", event_id: lostEventId(id), quotation_id: id, ...(reason ? { reason: String(reason).trim().slice(0, 140) } : {}) }
  const r = await enqueueErpEvent(c, { tenantId: ctx.tenantId, type: "quotation.lost", eventId: String(event.event_id), sourceId: id, event, actor: quoteActor(ctx), dependsOn: [sent[sent.length - 1].event_id] }, env)
  if (r.status === "refused") throw reusedEventId()
  if (r.status === "skipped") throw new FouladError("conflict", "Accounting (ERP) is not active for this business", { reason: "erp_not_active" })
  return { available: true as const, status: QUOTE_STATUS, quotation: viewOf(id, [...rows.filter((x) => x.event_id !== r.row.event_id), r.row], null, false), event_id: String(event.event_id), idempotent_replay: r.status === "exists" }
}

/**
 * Links a sent quotation to the Sedra order that fulfils it. ERP does NOT create an invoice here: the order raises its own
 * `order.invoiced` (the single revenue posting), and ERP links the two through the order id.
 */
export async function convertQuotation(ctx: QuoteCtx, id: string, orderId: string, deps: QuoteDeps = {}) {
  const c = ctx.container, env = deps.env ?? process.env
  await writeGate(c, ctx.tenantId, deps)
  const rows = await loadRows(c, ctx.tenantId, id)
  const sent = byType(rows, "quotation.sent").filter((r) => r.status !== "failed_permanent")
  if (!sent.length) throw new FouladError("conflict", "Only a sent quotation can be converted", { reason: "quotation_not_sent", quotation_id: id })
  if (rows.some((r) => r.type === "quotation.lost" && r.status !== "failed_permanent")) throw new FouladError("conflict", "A lost quotation cannot be converted", { reason: "quotation_lost", quotation_id: id })
  const prior = byType(rows, "quotation.converted").find((r) => r.status !== "failed_permanent")
  if (prior && prior.payload.order_id !== orderId) throw new FouladError("conflict", "This quotation is already linked to another order", { reason: "quotation_converted", quotation_id: id })
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({ entity: "order", fields: ["id", "sales_channel_id", "customer_id", "currency_code", "created_at"], filters: { id: orderId } })
  // An order of another business is reported as not found, like a missing one.
  if (!order?.sales_channel_id || (await TenantScope.tenantOfSalesChannel(c, order.sales_channel_id)) !== ctx.tenantId) throw new FouladError("not_found", "Order not found", { reason: "order_not_found" })
  const tenant = (await c.resolve(TENANT_MODULE).listTenants({ id: ctx.tenantId }, { take: 1 }))[0]
  const draft = draftOf(rows)
  if (draft?.customer_id && order.customer_id && draft.customer_id !== order.customer_id) throw new FouladError("conflict", "The order belongs to a different customer than the quotation", { reason: "customer_mismatch", quotation_id: id })
  const event = { type: "quotation.converted", event_id: convertedEventId(id), quotation_id: id, order_id: orderId, date: localDate(deps.now?.() ?? new Date(), tenant?.timezone ?? "Asia/Bahrain") }
  const r = await enqueueErpEvent(c, { tenantId: ctx.tenantId, type: "quotation.converted", eventId: event.event_id, sourceId: id, event, actor: quoteActor(ctx), dependsOn: [sent[sent.length - 1].event_id] }, env)
  if (r.status === "refused") throw reusedEventId()
  if (r.status === "skipped") throw new FouladError("conflict", "Accounting (ERP) is not active for this business", { reason: "erp_not_active" })
  return { available: true as const, status: QUOTE_STATUS, quotation: viewOf(id, [...rows.filter((x) => x.event_id !== r.row.event_id), r.row], null, false), event_id: event.event_id, idempotent_replay: r.status === "exists" }
}

/* ------------------------------------------------------------------ PDF */

/**
 * The quotation's PDF, issued by ERP ONCE per language (like every ERP document). The first call stores the bytes in the
 * business's private document store (foulad_payment_attachment) and records them on the quotation's sent event
 * (`meta.erp_pdf`); every later call serves the stored copy. A lock serialises concurrent first calls, because ERP will
 * answer 409 already_issued (hash only) to the loser. The bytes are checked against ERP's SHA-256 by the client.
 */
export async function quotationPdf(ctx: QuoteCtx, id: string, language: "en" | "ar", actorLabel: string, deps: QuoteDeps = {}) {
  const c = ctx.container
  if (!QUOTE_LANGUAGES.includes(language)) throw new FouladError("invalid_input", "language must be en or ar", { reason: "invalid_language" })
  const g = await quoteGate(c, ctx.tenantId, deps)
  if (!g.ok) return { available: false as const, reason: g.reason, status: QUOTE_STATUS, pdf: null }
  const read = async () => {
    const rows = await loadRows(c, ctx.tenantId, id)
    const sentRow = byType(rows, "quotation.sent").find((r) => r.status === "applied")
    if (!sentRow) throw new FouladError("conflict", "The quotation has not been sent to ERP yet", { reason: "quotation_not_sent", quotation_id: id })
    return { rows, sentRow }
  }
  const stored = async (sentRow: Row) => {
    const rec = sentRow.meta?.erp_pdf?.[language]
    if (!rec) return null
    const [a] = await c.resolve(MERCHANT_PAYMENTS_MODULE).listPaymentAttachments({ id: rec.attachment_id, tenant_id: ctx.tenantId }, { take: 1 })
    if (!a) return null
    return { available: true as const, status: QUOTE_STATUS, pdf: { language, document: rec.document, sha256: rec.sha256, size: rec.size, content_type: a.content_type as string, filename: `quotation-${rec.document}-${language}.pdf`.replace(/[^\w.\- ]/g, "_"), body: Buffer.from(a.data_base64, "base64"), stored: true } }
  }
  const first = await read()
  const have = await stored(first.sentRow)
  if (have) return have
  return withLock(c, `erp-quotation-pdf:${ctx.tenantId}:${id}:${language}`, async () => {
    const { sentRow } = await read()
    const again = await stored(sentRow)
    if (again) return again
    const cfg = deps.config === undefined ? erpGatewayConfig(deps.env ?? process.env) : deps.config
    if (!cfg) throw new FouladError("unavailable", "The ERP service is not configured", { reason: "erp_not_configured" })
    const res = await (deps.document ?? ((cf, b, q, l) => erpQuotationDocument(cf, b, q, l, deps.send)))(cfg, g.erpBusinessId, id, language)
    if (res.kind === "already_issued") throw new FouladError("conflict", "ERP issued this PDF before and will not issue it again; Core holds no copy", { reason: "erp_document_unavailable", sha256: res.sha256 })
    if (res.kind === "not_found") throw new FouladError("conflict", "ERP has no sent quotation for this id yet", { reason: "quotation_not_sent" })
    if (res.kind !== "issued") throw new FouladError("unavailable", "The ERP service could not issue the PDF; try again shortly", { reason: res.kind === "invalid" ? "erp_invalid_request" : (res as any).reason ?? "erp_unavailable" })
    if (res.size > MAX_PDF_BYTES) throw new FouladError("unavailable", "The PDF is too large to store", { reason: "document_too_large" })
    const att = await c.resolve(MERCHANT_PAYMENTS_MODULE).createPaymentAttachments({ tenant_id: ctx.tenantId, content_type: "application/pdf", size: res.size, filename: `quotation-${res.document}-${language}.pdf`.slice(0, 120), sha256: res.sha256, data_base64: res.pdf.toString("base64"), uploaded_by: actorLabel })
    const store = { ...(sentRow.meta?.erp_pdf ?? {}), [language]: { attachment_id: att.id, sha256: res.sha256, size: res.size, document: res.document, stored_at: (deps.now?.() ?? new Date()).toISOString() } }
    await svc(c).updateErpOutboxEvents({ id: sentRow.id, meta: { ...(sentRow.meta ?? {}), erp_pdf: store } })
    return { available: true as const, status: QUOTE_STATUS, pdf: { language, document: res.document, sha256: res.sha256, size: res.size, content_type: "application/pdf", filename: `quotation-${res.document}-${language}.pdf`.replace(/[^\w.\- ]/g, "_"), body: res.pdf, stored: true } }
  })
}

/**
 * finance.quotations.pdf: where a signed-in, authorized person downloads the PDF, and whether Core already stores it. Read-only: it never asks ERP to
 * issue anything (the first download in the app does, once), and it carries no file contents.
 */
export async function quotationPdfLink(c: any, tenantId: string, id: string, base: string, deps: QuoteDeps = {}) {
  const g = await quoteGate(c, tenantId, deps)
  if (!g.ok) return { available: false as const, reason: g.reason, status: QUOTE_STATUS, pdf: null }
  const rows = await loadRows(c, tenantId, id)
  const sentRow = byType(rows, "quotation.sent").find((r) => r.status === "applied")
  const store = sentRow?.meta?.erp_pdf ?? {}
  return {
    available: true as const, status: QUOTE_STATUS,
    pdf: {
      quotation_id: id, issued_by_erp: !!sentRow, downloadable: !!sentRow, document: sentRow?.erp_document ?? null,
      languages: Object.fromEntries(QUOTE_LANGUAGES.map((l) => [l, store[l] ? { stored: true, sha256: store[l].sha256, size: store[l].size } : { stored: false }])),
      download: sentRow ? { method: "GET", path: `${base}/finance/quotations/${id}/pdf?language=en`, requires_session: true } : null,
    },
  }
}
