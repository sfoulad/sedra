import { ContainerRegistrationKeys, generateEntityId, MathBN } from "@medusajs/framework/utils"
import { Sum, currencyKey, exact } from "../currency-totals"
import { ERP_MODULE } from "../../../modules/erp"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { erpGatewayConfig, feedEvents, reconcileEvents, type ErpGatewayConfig, type FeedPage, type ReconcileResult } from "./client"
import { erpEligible, erpSyncEnabled } from "./outbox"

/**
 * ERP to Core synchronization (contract erp-core-v1, "ERP-to-Core event feed"; ADR 0021 addendum).
 *
 * Protected by construction:
 * - Pull only. Core calls the private, signed gateway; the ERP never calls Core and Core exposes no endpoint for it.
 * - Behind SEDRA_ERP_SYNC, for test businesses whose ledger is `ready` only (the same gate as the outbox).
 * - Business-bound. Every event must carry the business id Core signed the request with; one foreign or malformed event
 *   refuses the whole page, nothing of it is stored and the cursor stays where it was (fail closed, audited).
 * - Exactly once. Rows are keyed by (business, ERP `event_id`), never by the id alone: each ERP site names its own
 *   documents, so two businesses can send the same id; a replayed page adds nothing. An event whose entity version is
 *   not newer than one Core holds is kept as `ignored_stale` and never applied.
 * - Durable checkpoint. The page's rows and the new cursor are written in one transaction, so a crash replays the page.
 * - Ownership. Only ERP-owned accounting documents arrive here (invoices and credit notes raised in ERPNext,
 *   depreciation). Core never takes stock, prices, catalogue, customers or orders from the ERP.
 * - Corrections. ERPNext never edits a submitted document: a cancellation arrives as `<kind>.cancelled` (version 2 of the
 *   same entity, so it supersedes the issue) and an amendment as a new document naming `amended_from`.
 * - Inbound reconciliation. `reconcileInbound` asks the ERP (read-only `reconcile`, with feed ids) about rows Core holds and
 *   compares amounts and cancellation state, then compares the feed's published totals with Core's journal.
 */
export const ERP_FEED_ISSUE_TYPES = ["invoice.issued", "credit_note.issued", "depreciation.posted"] as const
/** A cancellation in ERPNext of a document the feed already published: entity_version 2, `data.cancels_event_id`. */
export const ERP_FEED_CANCEL_TYPES = ["invoice.cancelled", "credit_note.cancelled", "depreciation.cancelled"] as const
export const ERP_FEED_TYPES = [...ERP_FEED_ISSUE_TYPES, ...ERP_FEED_CANCEL_TYPES] as const
/** Feed event type to the kind the ERP's reconcile totals are keyed by. */
const KIND_OF: Record<string, string> = {
  "invoice.issued": "invoice", "invoice.cancelled": "invoice", "credit_note.issued": "credit_note", "credit_note.cancelled": "credit_note",
  "depreciation.posted": "depreciation", "depreciation.cancelled": "depreciation",
}
export const ERP_FEED_CAPABILITY = "accounting.erp_feed"
export const ERP_FEED_MAX_DATA_BYTES = 64 * 1024
export const ERP_FEED_MAX_PAGES = 10

const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const str = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max

/** The contract check for one feed event, against the business Core asked for. Returns the failing field, or null. */
export function feedEventViolation(e: any, erpBusinessId: string): string | null {
  if (!e || typeof e !== "object" || Array.isArray(e)) return "event"
  if (!str(e.event_id, 200) || !e.event_id.startsWith("erp:")) return "event_id"
  if (e.origin !== "erp") return "origin"
  if (e.business_id !== erpBusinessId) return "business_id"
  if (!(ERP_FEED_TYPES as readonly string[]).includes(e.type)) return "type"
  if (!str(e.entity_type, 140)) return "entity_type"
  if (!str(e.entity_id, 140)) return "entity_id"
  if (!Number.isInteger(e.entity_version) || e.entity_version < 1) return "entity_version"
  if (typeof e.timestamp !== "string" || Number.isNaN(Date.parse(e.timestamp))) return "timestamp"
  for (const k of ["correlation_id", "causation_id", "actor_id"]) if (e[k] != null && !str(e[k], 200)) return k
  if (!e.data || typeof e.data !== "object" || Array.isArray(e.data)) return "data"
  if (Buffer.byteLength(JSON.stringify(e.data), "utf8") > ERP_FEED_MAX_DATA_BYTES) return "data_size"
  if ((ERP_FEED_CANCEL_TYPES as readonly string[]).includes(e.type)) {
    if (e.entity_version < 2) return "entity_version"
    // The cancellation names the issue of the same entity: its own id with version 1.
    if (!/:v\d+$/.test(e.event_id) || e.data.cancels_event_id !== e.event_id.replace(/:v\d+$/, ":v1")) return "cancels_event_id"
  }
  // Amounts are compared by inbound reconciliation: they must be finite numbers.
  const amountKey = e.type.startsWith("depreciation.") ? "amount" : "total"
  if (typeof e.data[amountKey] !== "number" || !Number.isFinite(e.data[amountKey])) return `data.${amountKey}`
  return null
}

async function auditFeed(c: any, tenantId: string, status: "failed" | "succeeded", input: Record<string, unknown>, result: Record<string, unknown> | null, error: string | null) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: "system", actor_id: "system", tenant_id: tenantId, capability: ERP_FEED_CAPABILITY, action_class: "read", status, channel: "system",
      input_redacted: input, result_summary: result, error, duration_ms: 0,
    })
  } catch {
    try { c.resolve?.("logger")?.warn?.(`[erp] could not audit feed pull for ${tenantId}`) } catch { /* logging never fails a pull */ }
  }
}

export type ApplySummary = { applied: number; ignored_stale: number; duplicate: number }

/**
 * Applies one validated page and stores its cursor in a single transaction. Returns the counts. Never logs `data`.
 */
export async function applyFeedPage(c: any, biz: { id: string; tenant_id: string; erp_business_id: string }, events: any[], next: string | null, now = new Date()): Promise<ApplySummary> {
  const out: ApplySummary = { applied: 0, ignored_stale: 0, duplicate: 0 }
  await pg(c).transaction(async (trx: any) => {
    for (const e of events) {
      const { rows: seen } = await trx.raw(`select 1 from foulad_erp_inbound where tenant_id = ? and event_id = ? and deleted_at is null limit 1`, [biz.tenant_id, e.event_id])
      if (seen.length) { out.duplicate += 1; continue }
      const { rows: held } = await trx.raw(
        `select max(entity_version)::int as v from foulad_erp_inbound
          where tenant_id = ? and entity_type = ? and entity_id = ? and status = 'applied' and deleted_at is null`,
        [biz.tenant_id, e.entity_type, e.entity_id])
      const stale = held[0]?.v != null && e.entity_version <= held[0].v
      const r = await trx.raw(
        `insert into foulad_erp_inbound (id, event_id, tenant_id, erp_business_id, type, entity_type, entity_id, entity_version,
                correlation_id, causation_id, erp_actor_id, erp_timestamp, data, status, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?) on conflict (tenant_id, event_id) where deleted_at is null do nothing`,
        [generateEntityId(undefined, "erpi"), e.event_id, biz.tenant_id, biz.erp_business_id, e.type, e.entity_type, e.entity_id, e.entity_version,
          e.correlation_id ?? null, e.causation_id ?? null, e.actor_id ?? null, new Date(e.timestamp), JSON.stringify(e.data), stale ? "ignored_stale" : "applied", now, now])
      if (!Number(r?.rowCount ?? 1)) { out.duplicate += 1; continue }
      if (stale) out.ignored_stale += 1
      else out.applied += 1
    }
    // The cursor moves only with its page. A null `next` keeps the stored cursor: a later replay is deduplicated.
    await trx.raw(
      `update foulad_erp_business set feed_cursor = coalesce(?, feed_cursor), feed_pulled_at = ?, feed_error_reason = null, updated_at = ? where id = ?`,
      [next, now, now, biz.id])
  })
  return out
}

export type FeedSummary = ApplySummary & { pages: number; skipped?: string; refused?: string; caught_up?: boolean }

/** Pulls and applies the ERP feed of one business, up to `maxPages` pages. */
export async function pullErpFeed(c: any, tenantId: string, opts: { env?: NodeJS.ProcessEnv; now?: Date; config?: ErpGatewayConfig | null; fetchPage?: (cfg: ErpGatewayConfig, business: string, after: string | null) => Promise<FeedPage>; maxPages?: number } = {}): Promise<FeedSummary> {
  const env = opts.env ?? process.env
  const out: FeedSummary = { pages: 0, applied: 0, ignored_stale: 0, duplicate: 0 }
  if (!erpSyncEnabled(env)) return { ...out, skipped: "disabled" }
  const cfg = opts.config === undefined ? erpGatewayConfig(env) : opts.config
  if (!cfg) return { ...out, skipped: "not_configured" }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { ...out, skipped: gate.reason }
  const [biz] = await svc(c).listErpBusinesses({ tenant_id: tenantId }, { take: 1 })
  if (!biz || biz.state !== "ready") return { ...out, skipped: "not_ready" }
  const fetchPage = opts.fetchPage ?? ((cf, b, after) => feedEvents(cf, b, after))
  const fail = async (reason: string, extra: Record<string, unknown> = {}) => {
    await svc(c).updateErpBusinesses({ id: biz.id, feed_error_reason: reason.slice(0, 120), feed_pulled_at: opts.now ?? new Date() })
    await auditFeed(c, tenantId, "failed", { erp_business_id: biz.erp_business_id, ...extra }, { pages: out.pages, applied: out.applied }, reason)
    return { ...out, refused: reason }
  }
  let cursor: string | null = biz.feed_cursor ?? null
  for (let i = 0; i < (opts.maxPages ?? ERP_FEED_MAX_PAGES); i++) {
    const page = await fetchPage(cfg, biz.erp_business_id, cursor)
    if (page.kind !== "ok") return fail(`feed_${page.reason}`)
    for (const e of page.events) {
      const bad = feedEventViolation(e, biz.erp_business_id)
      // One bad event refuses the page: nothing is stored and the cursor stays (fail closed). Ids only, never data.
      if (bad) return fail(`feed_contract:${bad}`, { event_id: typeof e?.event_id === "string" ? e.event_id.slice(0, 200) : null })
    }
    if (page.next !== null && !str(page.next, 512)) return fail("feed_contract:next")
    const s = await applyFeedPage(c, biz, page.events, page.next, opts.now)
    out.pages += 1
    out.applied += s.applied
    out.ignored_stale += s.ignored_stale
    out.duplicate += s.duplicate
    if (page.next) cursor = page.next
    if (!page.has_more || !page.next) { out.caught_up = true; break }
  }
  if (out.applied || out.ignored_stale) await auditFeed(c, tenantId, "succeeded", { erp_business_id: biz.erp_business_id }, { ...out }, null)
  return out
}

/** Every ready business; one failing business never stops the others. Called by the erp-sweep job. */
export async function pullErpFeeds(c: any, opts: Parameters<typeof pullErpFeed>[2] = {}) {
  if (!erpSyncEnabled(opts.env ?? process.env)) return { businesses: 0, applied: 0, refused: 0, caught_up: [] as string[], skipped: "disabled" as const }
  const businesses = await require("./business").allErpBusinesses(c, { state: "ready" })
  let applied = 0, refused = 0
  const caught_up: string[] = []
  for (const b of businesses) {
    try {
      const r = await pullErpFeed(c, b.tenant_id, opts)
      applied += r.applied
      if (r.caught_up) caught_up.push(b.tenant_id)
      if (r.refused) refused += 1
    } catch {
      refused += 1
      try { c.resolve?.("logger")?.warn?.(`[erp] feed pull failed for ${b.erp_business_id}`) } catch { /* logging never fails a pull */ }
    }
  }
  return { businesses: businesses.length, applied, refused, caught_up }
}

const amountOf = (d: any): number | null => { const v = d?.total ?? d?.amount; return typeof v === "number" && Number.isFinite(v) ? v : null }
const same = (a: number | null, b: number | null) => a !== null && b !== null && Math.abs(a - b) < 0.0005
/** Both sides name a currency and they differ: the same number is not the same amount. */
const otherCurrency = (a: unknown, b: unknown) => !!a && !!b && currencyKey(a) !== currencyKey(b)
const differs = (a: unknown, b: unknown) => MathBN.gte(MathBN.sub(exact(a), exact(b)).abs(), 0.0005)

/**
 * Whether Core's journal amounts of one kind and side (issues or cancellations) disagree with the ERP's published total.
 * Amounts are only added and compared within one currency. An ERP that reports per currency is compared per currency.
 * One that reports a single figure is compared only when Core's rows are of one currency; with several there is no
 * comparable total (the counts, and each row against its document, are still checked).
 */
export function feedAmountsDiffer(mine: Array<{ currency?: string | null; amount: string | number }>, erpTotal: number, erpByCurrency?: Record<string, number>): boolean {
  const core = new Map<string, Sum>()
  for (const m of mine) {
    const k = currencyKey(m.currency)
    core.set(k, (core.get(k) ?? new Sum()).add(m.amount))
  }
  if (erpByCurrency) {
    const erp = new Map(Object.entries(erpByCurrency).map(([k, v]) => [currencyKey(k), v]))
    return [...new Set([...core.keys(), ...erp.keys()])].some((k) => differs(core.get(k)?.value(), erp.get(k)))
  }
  return core.size <= 1 && differs([...core.values()][0]?.value(), erpTotal)
}

export type InboundReconcileSummary = { checked: number; matched: number; mismatch: number; erp_missing: number; totals: "matched" | "behind" | "mismatch" | null; skipped?: string }

/**
 * Inbound reconciliation for one business: rows Core holds are checked against the ERP's current documents, and the feed's
 * published totals against Core's journal. Read-only on the ERP side; on Core's side it writes only the reconcile fields and
 * an audit row (ids and reason codes, never document content) when something does not agree.
 * - A row is `matched` when the ERP has published that event with the same amount (a cancellation: the document is cancelled).
 *   An issued document that was cancelled afterwards still matches: its cancellation is a separate event.
 * - Totals: `matched` when Core's counts and amounts per kind equal the feed's; `behind` when Core holds fewer (it has not pulled
 *   the newest pages yet); otherwise `mismatch`. When the pull just before reached the end of the feed (`caughtUp`), holding fewer
 *   means the feed has events Core's cursor cannot reach: that is a `mismatch` too (the backstop for any cursor defect).
 * - Audit on change only: a row is reported when its status changes, the totals when they become `mismatch`.
 */
export async function reconcileInbound(c: any, tenantId: string, opts: { env?: NodeJS.ProcessEnv; now?: Date; config?: ErpGatewayConfig | null; reconcile?: (cfg: ErpGatewayConfig, business: string, ids: string[]) => Promise<ReconcileResult>; limit?: number; caughtUp?: boolean } = {}): Promise<InboundReconcileSummary> {
  const env = opts.env ?? process.env
  const out: InboundReconcileSummary = { checked: 0, matched: 0, mismatch: 0, erp_missing: 0, totals: null }
  if (!erpSyncEnabled(env)) return { ...out, skipped: "disabled" }
  const cfg = opts.config === undefined ? erpGatewayConfig(env) : opts.config
  if (!cfg) return { ...out, skipped: "not_configured" }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { ...out, skipped: gate.reason }
  const [biz] = await svc(c).listErpBusinesses({ tenant_id: tenantId }, { take: 1 })
  if (!biz || biz.state !== "ready") return { ...out, skipped: "not_ready" }
  const now = opts.now ?? new Date()
  const { rows } = await pg(c).raw(
    `select id, event_id, type, data, reconcile_status from foulad_erp_inbound
      where tenant_id = ? and deleted_at is null and coalesce(reconcile_status, '') <> 'matched'
      order by reconciled_at asc nulls first, erp_timestamp asc limit ?`, [tenantId, Math.min(opts.limit ?? 500, 500)])
  // An empty id list still asks for the totals: one known-missing id keeps the request valid.
  const ids = rows.length ? rows.map((r: any) => r.event_id) : [`erp:${biz.erp_business_id}:invoice:none:v1`]
  const res = await (opts.reconcile ?? ((cf, b, i) => reconcileEvents(cf, b, i)))(cfg, biz.erp_business_id, ids)
  if (res.kind !== "ok") return { ...out, skipped: `reconcile_${res.reason}` }
  const problems: Array<{ event_id: string; reason: string }> = []
  for (const r of rows) {
    const f = res.found[r.event_id]
    const cancel = (ERP_FEED_CANCEL_TYPES as readonly string[]).includes(r.type)
    const status: "matched" | "mismatch" | "erp_missing" = !f ? "erp_missing"
      : otherCurrency(r.data?.currency, f.currency) ? "mismatch"
      : cancel ? (f.cancelled === true && same(amountOf(r.data), f.amount) ? "matched" : "mismatch")
      : same(amountOf(r.data), f.amount) ? "matched" : "mismatch"
    out.checked += 1
    out[status] += 1
    if (status !== "matched" && status !== r.reconcile_status) problems.push({ event_id: r.event_id, reason: status })
    await pg(c).raw(`update foulad_erp_inbound set reconcile_status = ?, reconciled_at = ?, updated_at = ? where id = ?`, [status, now, now, r.id])
  }
  const feedTotals = res.totals?.feed
  if (feedTotals) {
    const { rows: mine } = await pg(c).raw(
      `select type, coalesce(data->>'currency', '') as currency, count(*)::int as n,
              coalesce(sum(case when jsonb_typeof(data->'total') = 'number' then (data->>'total')::numeric
                                when jsonb_typeof(data->'amount') = 'number' then (data->>'amount')::numeric else 0 end), 0)::text as amount
         from foulad_erp_inbound where tenant_id = ? and deleted_at is null group by 1, 2`, [tenantId])
    let behind = false, mismatch = false
    for (const kind of Object.keys(KIND_OF).map((t) => KIND_OF[t]).filter((k, i, a) => a.indexOf(k) === i)) {
      const t = feedTotals[kind] ?? { published: 0, published_amount: 0, cancelled: 0, cancelled_amount: 0 }
      const pick = (types: readonly string[]) => {
        const rows = mine.filter((m: any) => types.includes(m.type) && KIND_OF[m.type] === kind)
        return { rows, n: rows.reduce((a: number, m: any) => a + m.n, 0) }
      }
      const by = (key: "published_amount" | "cancelled_amount") => t.by_currency && Object.fromEntries(Object.entries(t.by_currency).map(([cur, v]) => [cur, v[key]]))
      const issued = pick(ERP_FEED_ISSUE_TYPES), cancelled = pick(ERP_FEED_CANCEL_TYPES)
      for (const [core, erp, erpAmount, erpByCurrency] of [[issued, t.published, t.published_amount, by("published_amount")], [cancelled, t.cancelled, t.cancelled_amount, by("cancelled_amount")]] as const) {
        if (core.n > erp) mismatch = true
        else if (core.n < erp) behind = true
        else if (feedAmountsDiffer(core.rows, erpAmount, erpByCurrency)) mismatch = true
      }
    }
    if (behind && !mismatch && opts.caughtUp) { mismatch = true; problems.push({ event_id: "*", reason: "totals_unreachable" }) }
    else if (mismatch) problems.push({ event_id: "*", reason: "totals_mismatch" })
    out.totals = mismatch ? "mismatch" : behind ? "behind" : "matched"
    await svc(c).updateErpBusinesses({ id: biz.id, feed_reconcile_status: out.totals, feed_reconciled_at: now })
    // Still in disagreement since the last pass: already audited.
    if (mismatch && biz.feed_reconcile_status === "mismatch") problems.splice(problems.findIndex((p) => p.event_id === "*"), 1)
  }
  if (problems.length) await auditFeed(c, tenantId, "failed", { erp_business_id: biz.erp_business_id, reconcile: problems.slice(0, 50) }, { checked: out.checked, mismatch: out.mismatch, erp_missing: out.erp_missing, totals: out.totals }, "inbound_reconcile_disagreement")
  return out
}

/** Every ready business; one failing business never stops the others. Called by the erp-sweep job after the feed pull. */
export async function reconcileInboundAll(c: any, opts: Parameters<typeof reconcileInbound>[2] & { caughtUpTenants?: string[] } = {}) {
  if (!erpSyncEnabled(opts.env ?? process.env)) return { businesses: 0, mismatch: 0, erp_missing: 0, totals_mismatch: 0 }
  const businesses = await require("./business").allErpBusinesses(c, { state: "ready" })
  let mismatch = 0, missing = 0, totals = 0
  for (const b of businesses) {
    try {
      const r = await reconcileInbound(c, b.tenant_id, { ...opts, caughtUp: opts.caughtUpTenants?.includes(b.tenant_id) ?? false })
      mismatch += r.mismatch; missing += r.erp_missing; if (r.totals === "mismatch") totals += 1
    } catch {
      try { c.resolve?.("logger")?.warn?.(`[erp] inbound reconcile failed for ${b.erp_business_id}`) } catch { /* logging never fails a sweep */ }
    }
  }
  return { businesses: businesses.length, mismatch, erp_missing: missing, totals_mismatch: totals }
}

/** accounting.sync_status: the inbound half (counts and reason codes only). */
export async function erpFeedStatus(c: any, tenantId: string) {
  const [biz] = await svc(c).listErpBusinesses({ tenant_id: tenantId }, { take: 1 })
  const { rows } = await pg(c).raw(
    `select status, type, count(*)::int as n, max(erp_timestamp) as latest from foulad_erp_inbound
      where tenant_id = ? and deleted_at is null group by status, type`, [tenantId])
  const by_type: Record<string, number> = {}
  let applied = 0, ignored = 0, latest: Date | null = null
  for (const r of rows) {
    if (r.status === "applied") { applied += r.n; by_type[r.type] = (by_type[r.type] ?? 0) + r.n } else ignored += r.n
    if (r.latest && (!latest || new Date(r.latest) > latest)) latest = new Date(r.latest)
  }
  const { rows: rec } = await pg(c).raw(
    `select reconcile_status as s, count(*)::int as n from foulad_erp_inbound where tenant_id = ? and deleted_at is null and reconcile_status is not null group by reconcile_status`, [tenantId])
  const reconcile: Record<string, number> = {}
  for (const r of rec) reconcile[r.s] = r.n
  return {
    applied, ignored_stale: ignored, by_type, latest_event_at: latest, pulled_at: biz?.feed_pulled_at ?? null, last_error_reason: biz?.feed_error_reason ?? null,
    reconcile: { rows: reconcile, totals: biz?.feed_reconcile_status ?? null, reconciled_at: biz?.feed_reconciled_at ?? null },
  }
}
