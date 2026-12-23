// SYNTHETIC data only. Release-time revalidation (release-revalidate.ts, called from planRelease of #400's releaseHeldEvents): live reads, block reasons, immutability, digest binding.
// The database/query layer is an in-memory fake; the real PostgreSQL run of the same SQL is integration-tests/http/erp-release-revalidate.spec.ts.
jest.mock("../../../modules/erp", () => ({ ERP_MODULE: "erp" }))
const mockPeriod = jest.fn()
jest.mock("../erp/outbox", () => ({ erpSyncEnabled: () => true, erpEligible: async () => ({ ok: true }), filedPeriodOf: (...a: any[]) => mockPeriod(...a) }))
import { revalidateForRelease } from "../erp/release-revalidate"
import { releaseHeldEvents } from "../erp/release-held"
import { remainingCancelCorrection } from "../erp/cancel-correction"
import { RELEASE_CATALOGUE } from "../erp/release-allowlist"

const afterOf = (sql: string, a: any[]) => (sql.includes("(created_at, id) >") ? { at: new Date(a[a.length - 2]).getTime(), id: String(a[a.length - 1]) } : null)
const laterHeld = (r: any, after: { at: number; id: string } | null) => !!after && r.status === "held" && (new Date(r.created_at).getTime() > after.at || (new Date(r.created_at).getTime() === after.at && r.id > after.id))
const T = "ten_syn_1", T2 = "ten_syn_2", OID = "ord_syn_rv"
const INVOICE = `ord_${OID}:invoiced`
// Order: widget 2 x net 5 + 10% (gross 11.000) and delivery net 1 + 10% (gross 1.100) = 12.100 BHD.
const order = () => ({ id: OID, currency_code: "bhd", items: [{ id: "i1", quantity: 2, variant_sku: "SYN-WIDGET", subtotal: 10, discount_subtotal: 0, tax_total: 1, tax_lines: [{ rate: 10 }] }], shipping_methods: [{ amount: 1, subtotal: 1, discount_subtotal: 0, tax_total: 0.1, tax_lines: [{ rate: 10 }] }] })
const ret = (id: string, qty: number) => ({ type: "order.returned", event_id: id, order_id: OID, date: "2026-12-22", lines: [{ sku: "SYN-WIDGET", qty }] })
const refund = (id: string, amount: number, taxLines: any[] = []) => ({ type: "payment.refunded", event_id: id, order_id: OID, date: "2026-12-22", amount, invoice_ref: INVOICE, tax_lines: taxLines })
const cancelFull = { type: "order.cancelled", event_id: `ord_${OID}:cancelled`, order_id: OID, date: "2026-12-22" }

/** In-memory read layer: the outbox rows (invoice row, credit rows) and the order. Counts every read so "live reads" can be asserted. */
function world(rows: any[], ord: any = order()) {
  const reads = { raw: 0, graph: 0 }
  const c: any = {
    resolve: (k: string) => (k === "query" ? { graph: async () => { reads.graph++; return { data: ord ? [ord] : [] } } } : {
      raw: async (sql: string, a: any[]) => {
        reads.raw++
        if (sql.includes("select status from foulad_erp_outbox where tenant_id = ? and event_id = ?")) { const r = rows.find((x) => x.tenant_id === a[0] && x.event_id === a[1]); return { rows: r ? [{ status: r.status }] : [] } }
        if (sql.includes("payload->>'order_id' = ?")) {
          const after = afterOf(sql, a)
          const [t, oid, ...exclude] = after ? a.slice(0, -2) : a
          return { rows: rows.filter((r) => r.tenant_id === t && r.payload?.order_id === oid && !["failed_permanent", "skipped"].includes(r.status) && !exclude.includes(r.event_id) && !laterHeld(r, after)
            && (r.type === "order.returned" || (r.type === "payment.refunded" && r.payload.invoice_ref !== undefined) || (r.type === "order.cancelled" && r.payload.credit_amount !== undefined))).map((r) => ({ type: r.type, event_id: r.event_id, payload: r.payload })) }
        }
        throw new Error(`unexpected sql ${sql.slice(0, 60)}`)
      },
    }),
  }
  return { c, reads, rows }
}
const row = (ev: any, extra: any = {}) => ({ id: `erpo_${ev.event_id}`, tenant_id: T, event_id: ev.event_id, type: ev.type, status: "pending", payload: ev, ...extra })
const invoiceRow = (status = "pending") => ({ id: "erpo_inv", tenant_id: T, event_id: INVOICE, type: "order.invoiced", status, payload: { order_id: OID } })
const deepFreeze = <X>(o: X): X => { if (o && typeof o === "object") { Object.values(o).forEach(deepFreeze); Object.freeze(o) } return o }

beforeEach(() => mockPeriod.mockReset().mockResolvedValue(null))

describe("revalidateForRelease (synthetic)", () => {
  it("happy path: unchanged state is valid for each credit-bearing event", async () => {
    const w = world([invoiceRow()])
    expect(await revalidateForRelease(w.c, T, ret("ret_syn_1", 2))).toMatchObject({ ok: true, stored: "11.000", outstanding: "12.100" })
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_1", 12.1))).toMatchObject({ ok: true })
    expect(await revalidateForRelease(w.c, T, cancelFull)).toMatchObject({ ok: true })
  })

  it("credit_exceeds_outstanding: a return larger than what is still creditable (stored vs outstanding reported)", async () => {
    const w = world([invoiceRow(), row(refund("ref_syn_0", 5))])
    const b = await revalidateForRelease(w.c, T, ret("ret_syn_1", 2))
    expect(b).toMatchObject({ reason: "credit_exceeds_outstanding", stored: "11.000", outstanding: "7.100" })
  })

  it("credit_exceeds_outstanding: a standalone refund after returns used the invoice", async () => {
    const w = world([invoiceRow(), row(ret("ret_syn_0", 2))])
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_1", 8))).toMatchObject({ reason: "credit_exceeds_outstanding", stored: "8.000", outstanding: "1.100" })
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_2", 1.1))).toMatchObject({ ok: true })   // exactly the outstanding is fine
  })

  it("a refund that pays a credit note (no invoice_ref) credits nothing, whatever its amount", async () => {
    const w = world([invoiceRow(), row(ret("ret_syn_0", 2))])
    expect(await revalidateForRelease(w.c, T, { ...refund("ref_syn_3", 99), invoice_ref: undefined, tax_lines: undefined })).toMatchObject({ ok: true, detail: "no_credit" })
  })

  it("a full cancellation after a credit would credit the invoice twice: credit_exceeds_outstanding", async () => {
    const w = world([invoiceRow(), row(refund("ref_syn_0", 5))])
    expect(await revalidateForRelease(w.c, T, cancelFull)).toMatchObject({ reason: "credit_exceeds_outstanding", stored: "12.100", outstanding: "7.100" })
  })

  it("partial cancellation: valid when equal to the remaining correction now; exceeds after a later credit; amount_changed after a credit is gone", async () => {
    const o = order()
    const refundEv = refund("ref_syn_0", 2, [{ sku: "SYN-WIDGET", rate: "10.00", taxable_amount: "1.636", tax_amount: "0.164" }, { sku: "SEDRA-DELIVERY", rate: "10.00", taxable_amount: "0.182", tax_amount: "0.018" }])
    const fresh = remainingCancelCorrection(o, "SEDRA-DELIVERY", { standaloneTaxLines: [refundEv.tax_lines], returns: [] })
    expect(fresh.kind).toBe("partial")
    const partial = { ...cancelFull, credit_amount: (fresh as any).credit_amount, tax_lines: (fresh as any).tax_lines }
    expect(partial.credit_amount).toBe("10.100")
    const w = world([invoiceRow(), row(refundEv)])
    expect(await revalidateForRelease(w.c, T, partial)).toMatchObject({ ok: true })
    w.rows.push(row(ret("ret_syn_late", 2)))                                       // a credit recorded since the hold
    expect(await revalidateForRelease(w.c, T, partial)).toMatchObject({ reason: "credit_exceeds_outstanding", stored: "10.100", outstanding: "0.000" })
    w.rows.length = 0; w.rows.push(invoiceRow())                                // the earlier refund no longer counts
    expect(await revalidateForRelease(w.c, T, partial)).toMatchObject({ reason: "amount_changed", stored: "10.100", outstanding: "12.100" })
  })

  it("closed_period: the filed-period check of enqueue time is re-run for the event's date, tenant-scoped", async () => {
    mockPeriod.mockResolvedValue({ period_start: "2026-12-01", period_end: "2026-12-31", date: "2026-12-22" })
    const w = world([invoiceRow()])
    const b = await revalidateForRelease(w.c, T, ret("ret_syn_1", 1))
    expect(b).toMatchObject({ reason: "closed_period", period: { period_start: "2026-12-01", period_end: "2026-12-31" } })
    expect(mockPeriod).toHaveBeenCalledWith(w.c, T, "order.returned", expect.objectContaining({ event_id: "ret_syn_1" }), expect.anything())
    expect(w.reads.graph).toBe(0)   // stops at the period: no order read needed
  })

  it("invoice_missing (no row, skipped pre_ledger, dead-lettered) and order_not_found", async () => {
    for (const rows of [[], [invoiceRow("skipped")], [invoiceRow("failed_permanent")]]) expect(await revalidateForRelease(world(rows).c, T, ret("ret_syn_1", 1))).toMatchObject({ reason: "invoice_missing" })
    expect(await revalidateForRelease(world([invoiceRow()], null).c, T, ret("ret_syn_1", 1))).toMatchObject({ reason: "order_not_found" })
    expect(await revalidateForRelease(world([{ ...invoiceRow(), tenant_id: T2 }]).c, T, ret("ret_syn_1", 1))).toMatchObject({ reason: "invoice_missing" })   // another tenant's invoice never counts
  })

  it("uses LIVE reads, not the stored amount: the same event is valid, then blocked, as the database changes; and the event is never mutated", async () => {
    const ev = deepFreeze(ret("ret_syn_1", 2))   // frozen: any write would throw in strict mode
    const w = world([invoiceRow()])
    const snap = JSON.stringify(ev)
    expect(await revalidateForRelease(w.c, T, ev)).toMatchObject({ ok: true })
    const reads = w.reads.raw
    w.rows.push(row(refund("ref_syn_new", 5)))
    expect(await revalidateForRelease(w.c, T, ev)).toMatchObject({ reason: "credit_exceeds_outstanding" })
    expect(w.reads.raw).toBeGreaterThan(reads)
    expect(w.reads.graph).toBe(2)   // the order is re-read every time
    expect(JSON.stringify(ev)).toBe(snap)
  })

  it("credits of the same release set: rows still held count as prior credits unless they are ignored (later in the set, or blocked); other tenants never count", async () => {
    const w = world([invoiceRow(), { ...row(ret("ret_syn_a", 2)), status: "held" }])
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_1", 5))).toMatchObject({ reason: "credit_exceeds_outstanding", stored: "5.000", outstanding: "1.100" })
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_1", 5), { ignore: ["ret_syn_a"] })).toMatchObject({ ok: true })   // judged before it: it does not count
    w.rows.push({ ...row(ret("ret_syn_x", 2)), tenant_id: T2, status: "held" })
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_1", 1.1))).toMatchObject({ ok: true })   // 1.100 is exactly what is left after ret_syn_a; the other tenant's credit counts for nobody here
  })

  it("the credit and period reads go through the handler's transaction when one is given", async () => {
    const w = world([invoiceRow()])
    const seen: string[] = []
    const trx = { raw: async (sql: string, a: any[]) => { seen.push(sql.slice(0, 40)); return w.c.resolve("__pg_connection__").raw(sql, a) } }
    expect(await revalidateForRelease(w.c, T, ret("ret_syn_1", 1), { trx })).toMatchObject({ ok: true })
    expect(seen.length).toBe(2)   // the invoice row and the credit read; the period check receives the transaction as well
    expect(mockPeriod).toHaveBeenLastCalledWith(w.c, T, "order.returned", expect.anything(), trx)
  })

  it("a dateless or non-credit event only gets the period check", async () => {
    const w = world([])
    expect(await revalidateForRelease(w.c, T, { type: "payment.captured", event_id: "p1", order_id: OID, date: "2026-12-22", amount: 1 })).toMatchObject({ ok: true, detail: "no_credit" })
    expect(w.reads.raw + w.reads.graph).toBe(0)
  })
})

describe("revalidation inside releaseHeldEvents / planRelease (synthetic)", () => {
  // The revalidation applies to the event TYPE, not to the hold reason. The booking reason is no longer in the release catalogue (it is not releasable until the booking
  // mapping has its own enable flag), so this spec adds a synthetic carrier reason with the credit-bearing types to the catalogue for its own duration only.
  const HOLD = "erp_syn_revalidation_carrier"
  beforeAll(() => { (RELEASE_CATALOGUE as any)[HOLD] = ["payment.refunded", "order.cancelled", "order.invoiced"] })
  afterAll(() => { delete (RELEASE_CATALOGUE as any)[HOLD] })
  const ALLOW = `${HOLD}:payment.refunded|order.cancelled|order.invoiced`
  const env = { SEDRA_ERP_RELEASE_HELD_ALLOWLIST: ALLOW } as NodeJS.ProcessEnv
  const lifecycle = { booking_lifecycle: { booking_id: "bkg_syn_1" } }
  const heldRef = (id: string, amount: number, extra: any = {}) => ({ ...row(refund(id, amount)), status: "held", last_error_reason: HOLD, meta: lifecycle, ...extra })
  function releaseWorld(initial: any[], ord = order()) {
    // One shared array: the credit SQL of the fake sees every stored row, held ones included (as the real query does).
    const all: any[] = [invoiceRow(), ...initial.map((r, i) => ({ deleted_at: null, depends_on: [], attempts: 3, created_at: new Date(2026, 11, 1, 0, i), ...r }))]
    const w = world(all, ord)
    const base = w.c.resolve
    const seen: { sql: string; trx: boolean }[] = []
    let chain: Promise<unknown> = Promise.resolve()
    const handle = (inTrx: boolean) => async (sql: string, a: any[]) => {
      await Promise.resolve()
      seen.push({ sql, trx: inTrx })
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [] }
      if (sql.includes("select current_setting('lock_timeout')")) return { rows: [{ v: "0" }] }   // order-credit-lock.ts on a transaction
      if (sql.includes("set_config('lock_timeout'")) return { rows: [] }
      if (sql.includes("select distinct payload->>'order_id' as order_id")) return { rows: [...new Set(all.filter((r: any) => r.tenant_id === a[0] && a.slice(1).includes(r.event_id)).map((r: any) => r.payload?.order_id).filter(Boolean))].map((order_id) => ({ order_id })) }   // the orders of the bound rows (release-held.ts)
      if (/for update/.test(sql)) return { rows: [] }
      if (sql.includes("update foulad_erp_outbox set status = 'pending'")) {
        const [now, meta, id, tenant, reason, type, payload] = a
        const r = all.find((x) => x.id === id && x.tenant_id === tenant && x.status === "held" && x.last_error_reason === reason && x.type === type && JSON.stringify(x.payload) === payload)
        if (!r) return { rows: [] }
        Object.assign(r, { status: "pending", attempts: 0, next_attempt_at: now, last_error_reason: null, meta: JSON.parse(meta) }); return { rows: [{ event_id: r.event_id }] }
      }
      return base("__pg_connection__").raw(sql, a)
    }
    const c: any = { resolve: (k: string) => k === "erp" ? {
      listErpOutboxEvents: async (f: any, o: any) => all.filter((r) => Object.entries(f).every(([k2, v]) => (Array.isArray(v) ? v.includes(r[k2]) : r[k2] === v))).slice(0, o?.take ?? 1000).map((r) => structuredClone(r)),
    } : k === "__pg_connection__" ? { raw: handle(false), transaction: (fn: any) => { const run = chain.then(() => fn({ raw: handle(true) })); chain = run.catch(() => undefined); return run } } : base(k) }
    return { c, all, seen }
  }
  const T_ID = { tenantId: T, reasons: [HOLD], env }
  const snap = (r: any) => JSON.stringify([r.event_id, r.status, r.last_error_reason, r.payload, r.depends_on, r.meta, r.attempts])

  it("a stale credit stays exactly as stored: reported as blocked_revalidation with the reason, in the preview and in the handler; nothing is written for it", async () => {
    const w = releaseWorld([row(ret("ret_syn_0", 2)), heldRef("ref_syn_1", 5)])
    const before = snap(w.all.find((r) => r.event_id === "ref_syn_1"))
    const dry = await releaseHeldEvents(w.c, { ...T_ID, dryRun: true })
    expect(dry).toMatchObject({ released: 0, event_ids: [] })
    expect(dry.by_reason[HOLD]).toMatchObject({ held: 1, released: 0, blocked_revalidation: 1 })
    expect(dry.blocked[0]).toMatchObject({ event_id: "ref_syn_1", reason: HOLD, detail: "revalidate:credit_exceeds_outstanding:5.000>1.100" })
    expect(dry.revalidation).toEqual([{ event_id: "ref_syn_1", ok: false, reason: "credit_exceeds_outstanding", detail: "credit_exceeds_outstanding:5.000>1.100", stored: "5.000", outstanding: "1.100" }])
    // The handler needs ids and digest bound to a preview; with the blocked id nothing is in the set, so it refuses and writes nothing.
    await expect(releaseHeldEvents(w.c, { ...T_ID, eventIds: ["ref_syn_1"], digest: dry.digest })).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
    expect(snap(w.all.find((r) => r.event_id === "ref_syn_1"))).toBe(before)   // status, reason, payload, depends_on, event_id, meta (no release_blocked note), attempts
  })

  it("an unchanged state is released once through preview -> digest -> execute; the verdict is part of the digest and the credit read of the handler runs in its transaction", async () => {
    const w = releaseWorld([heldRef("ref_syn_1", 5)])
    const dry = await releaseHeldEvents(w.c, { ...T_ID, dryRun: true })
    expect(dry).toMatchObject({ released: 1, event_ids: ["ref_syn_1"] })
    expect(dry.revalidation[0]).toMatchObject({ ok: true, stored: "5.000", outstanding: "12.100" })
    w.seen.length = 0
    const out = await releaseHeldEvents(w.c, { ...T_ID, eventIds: dry.event_ids, digest: dry.digest, by: "user_p" })
    expect(out).toMatchObject({ released: 1, event_ids: ["ref_syn_1"], digest: dry.digest })
    const credit = w.seen.filter((x) => x.sql.includes("payload->>'order_id' = ?"))
    expect(credit.length).toBeGreaterThan(0)
    expect(credit.every((x) => x.trx)).toBe(true)                                  // the credit read is under the row locks
    expect(w.seen.filter((x) => x.sql.includes("select status from foulad_erp_outbox")).every((x) => x.trx)).toBe(true)
    expect(w.seen.findIndex((x) => /for update/.test(x.sql))).toBeLessThan(w.seen.findIndex((x) => x.sql.includes("payload->>'order_id' = ?")))
    // Lock order: the order credit lock comes BEFORE the outbox row locks, and the credit read comes after both, all in the transaction.
    const lockAt = w.seen.findIndex((x) => x.sql.includes("pg_advisory_xact_lock"))
    expect(lockAt).toBeGreaterThanOrEqual(0)
    expect(w.seen[lockAt].trx).toBe(true)
    expect(lockAt).toBeLessThan(w.seen.findIndex((x) => /for update/.test(x.sql)))
    expect(mockPeriod.mock.calls.at(-1)![4]).toBeDefined()                         // the period read got the transaction too
    expect(w.all.find((r) => r.event_id === "ref_syn_1")).toMatchObject({ status: "pending", last_error_reason: null, payload: refund("ref_syn_1", 5) })
  })

  it("the digest binds the verdict: a credit recorded between preview and execution changes it (release_set_changed) even when the row would still be valid", async () => {
    const w = releaseWorld([heldRef("ref_syn_1", 5)])
    const dry = await releaseHeldEvents(w.c, { ...T_ID, dryRun: true })
    w.all.push({ ...row(refund("ref_syn_other", 1)), status: "pending" })          // 1.000 more credited: outstanding 12.100 -> 11.100; 5.000 still fits
    const again = await releaseHeldEvents(w.c, { ...T_ID, dryRun: true })
    expect(again.event_ids).toEqual(["ref_syn_1"])
    expect(again.digest).not.toBe(dry.digest)                                      // same ids, same stored event, different verdict basis
    await expect(releaseHeldEvents(w.c, { ...T_ID, eventIds: dry.event_ids, digest: dry.digest })).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
    expect(w.all.find((r) => r.event_id === "ref_syn_1")!.status).toBe("held")
  })

  it("two held credits that together exceed the invoice: the first in release order wins, the second is blocked and stays held (whatever the row order)", async () => {
    const w = releaseWorld([heldRef("ref_syn_a", 8), heldRef("ref_syn_b", 8)])
    const dry = await releaseHeldEvents(w.c, { ...T_ID, dryRun: true })
    expect(dry.event_ids).toEqual(["ref_syn_a"])
    expect(dry.by_reason[HOLD]).toMatchObject({ released: 1, blocked_revalidation: 1 })
    expect(dry.revalidation.map((v: any) => [v.event_id, v.ok])).toEqual([["ref_syn_a", true], ["ref_syn_b", false]])
    const out = await releaseHeldEvents(w.c, { ...T_ID, eventIds: dry.event_ids, digest: dry.digest })
    expect(out.event_ids).toEqual(["ref_syn_a"])
    expect(w.all.find((r) => r.event_id === "ref_syn_b")).toMatchObject({ status: "held", last_error_reason: HOLD })
  })

  it("closed_period blocks; a dependent of a blocked row stays held (dependency_blocked) and is never released ahead of it", async () => {
    mockPeriod.mockImplementation(async (_c: any, _t: string, _type: string, ev: any) => (ev.event_id === "ref_syn_1" ? { period_start: "2026-12-01", period_end: "2026-12-31", date: "2026-12-22" } : null))
    const w = releaseWorld([heldRef("ref_syn_1", 1), heldRef("ref_syn_2", 1, { depends_on: ["ref_syn_1"] })])
    const before = w.all.filter((r) => r.status === "held").map(snap)
    const dry = await releaseHeldEvents(w.c, { ...T_ID, dryRun: true })
    expect(dry).toMatchObject({ released: 0 })
    expect(dry.by_reason[HOLD]).toMatchObject({ blocked_revalidation: 1, blocked_dependency: 1 })
    expect(dry.blocked.map((b: any) => [b.event_id, b.detail])).toEqual([["ref_syn_1", "revalidate:closed_period:2026-12-01..2026-12-31"], ["ref_syn_2", "dependency_blocked"]])
    expect(w.all.filter((r) => r.status === "held").map(snap)).toEqual(before)
  })

  it("the unset allowlist refuses the preview and the handler before any read", async () => {
    const w = releaseWorld([heldRef("ref_syn_1", 5)])
    await expect(releaseHeldEvents(w.c, { tenantId: T, reasons: [HOLD], dryRun: true, env: {} })).rejects.toMatchObject({ details: { reason: "release_allowlist_empty" } })
    await expect(releaseHeldEvents(w.c, { tenantId: T, reasons: [HOLD], eventIds: ["ref_syn_1"], digest: "a".repeat(64), env: {} })).rejects.toMatchObject({ details: { reason: "release_allowlist_empty" } })
    expect(w.seen).toEqual([])
  })
})
