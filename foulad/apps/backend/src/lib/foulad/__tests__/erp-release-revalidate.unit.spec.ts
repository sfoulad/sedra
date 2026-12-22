// SYNTHETIC data only. Release-time revalidation (release-revalidate.ts + releaseHeldEvents): live reads, block reasons, immutability.
// The database/query layer is an in-memory fake; the real PostgreSQL run of the same SQL is integration-tests/http/erp-release-revalidate.spec.ts.
jest.mock("../../../modules/erp", () => ({ ERP_MODULE: "erp" }))
const mockPeriod = jest.fn()
jest.mock("../erp/outbox", () => ({ erpSyncEnabled: () => true, erpEligible: async () => ({ ok: true }), filedPeriodOf: (...a: any[]) => mockPeriod(...a) }))
import { revalidateForRelease } from "../erp/release-revalidate"
import { releaseHeldEvents } from "../erp/release-held"
import { remainingCancelCorrection } from "../erp/cancel-correction"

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
          const [t, oid, exclude] = a
          return { rows: rows.filter((r) => r.tenant_id === t && r.payload?.order_id === oid && !["failed_permanent", "skipped"].includes(r.status) && r.event_id !== exclude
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
    expect(await revalidateForRelease(w.c, T, ret("ret_syn_1", 2))).toBeNull()
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_1", 12.1))).toBeNull()
    expect(await revalidateForRelease(w.c, T, cancelFull)).toBeNull()
  })

  it("credit_exceeds_outstanding: a return larger than what is still creditable (stored vs outstanding reported)", async () => {
    const w = world([invoiceRow(), row(refund("ref_syn_0", 5))])
    const b = await revalidateForRelease(w.c, T, ret("ret_syn_1", 2))
    expect(b).toMatchObject({ reason: "credit_exceeds_outstanding", stored: "11.000", outstanding: "7.100" })
  })

  it("credit_exceeds_outstanding: a standalone refund after returns used the invoice", async () => {
    const w = world([invoiceRow(), row(ret("ret_syn_0", 2))])
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_1", 8))).toMatchObject({ reason: "credit_exceeds_outstanding", stored: "8.000", outstanding: "1.100" })
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_2", 1.1))).toBeNull()   // exactly the outstanding is fine
  })

  it("a refund that pays a credit note (no invoice_ref) credits nothing, whatever its amount", async () => {
    const w = world([invoiceRow(), row(ret("ret_syn_0", 2))])
    expect(await revalidateForRelease(w.c, T, { ...refund("ref_syn_3", 99), invoice_ref: undefined, tax_lines: undefined })).toBeNull()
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
    expect(await revalidateForRelease(w.c, T, partial)).toBeNull()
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
    expect(mockPeriod).toHaveBeenCalledWith(w.c, T, "order.returned", expect.objectContaining({ event_id: "ret_syn_1" }))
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
    expect(await revalidateForRelease(w.c, T, ev)).toBeNull()
    const reads = w.reads.raw
    w.rows.push(row(refund("ref_syn_new", 5)))
    expect(await revalidateForRelease(w.c, T, ev)).toMatchObject({ reason: "credit_exceeds_outstanding" })
    expect(w.reads.raw).toBeGreaterThan(reads)
    expect(w.reads.graph).toBe(2)   // the order is re-read every time
    expect(JSON.stringify(ev)).toBe(snap)
  })

  it("credits released earlier in the same call count (deduped by event id and tenant)", async () => {
    const w = world([invoiceRow()])
    const first = { tenant_id: T, type: "order.returned", event_id: "ret_syn_a", payload: ret("ret_syn_a", 2) }
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_1", 5), [first])).toMatchObject({ reason: "credit_exceeds_outstanding", stored: "5.000", outstanding: "1.100" })
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_1", 5), [{ ...first, tenant_id: T2 }])).toBeNull()   // another tenant's release is no prior credit
    w.rows.push(row(ret("ret_syn_a", 2)))   // the same credit already visible in the database: counted once, not twice
    expect(await revalidateForRelease(w.c, T, refund("ref_syn_1", 1.1), [first])).toBeNull()
  })

  it("a dateless or non-credit event only gets the period check", async () => {
    const w = world([])
    expect(await revalidateForRelease(w.c, T, { type: "payment.captured", event_id: "p1", order_id: OID, date: "2026-12-22", amount: 1 })).toBeNull()
    expect(w.reads.raw + w.reads.graph).toBe(0)
  })
})

describe("releaseHeldEvents with revalidation (synthetic)", () => {
  const HOLD = "erp_booking_unconfirmed"   // any confirmed hold reason; credit events use the same release path
  function releaseWorld(initial: any[], ord = order()) {
    const w = world([invoiceRow(), ...initial.filter((r) => r.status !== "held")], ord)
    const held = initial.filter((r) => r.status === "held").map((r, i) => ({ deleted_at: null, depends_on: [], meta: null, attempts: 3, created_at: new Date(2026, 11, 1, 0, i), ...r }))
    const all = [...w.rows, ...held]
    const base = w.c.resolve
    const c: any = { resolve: (k: string) => k === "erp" ? {
      listErpOutboxEvents: async (f: any, o: any) => all.filter((r) => Object.entries(f).every(([k2, v]) => (Array.isArray(v) ? v.includes(r[k2]) : r[k2] === v))).slice(0, o?.take ?? 1000),
      updateErpOutboxEvents: async (u: any[]) => { for (const x of u) Object.assign(all.find((r) => r.id === x.id)!, x) },
    } : k === "__pg_connection__" ? { raw: async (sql: string, a: any[]) => {
      if (sql.includes("update foulad_erp_outbox set status = 'pending'")) {
        const [now, payload, meta, id, tenant, fromStatus, reason] = a
        const r = all.find((x) => x.id === id && x.tenant_id === tenant && x.status === fromStatus && x.last_error_reason === reason)
        if (!r) return { rows: [] }
        Object.assign(r, { status: "pending", attempts: 0, next_attempt_at: now, last_error_reason: null, payload: JSON.parse(payload), meta: JSON.parse(meta) }); return { rows: [{ event_id: r.event_id }] }
      }
      return base("__pg_connection__").raw(sql, a)
    } } : base(k) }
    return { c, all }
  }
  const heldRet = (id: string, qty: number, extra: any = {}) => ({ ...row(ret(id, qty)), status: "held", last_error_reason: HOLD, ...extra })

  it("a stale credit stays held with a clear reason; the payload and everything else are exactly as stored; dry run counts blocked_revalidation", async () => {
    const w = releaseWorld([row(refund("ref_syn_0", 5)), heldRet("ret_syn_1", 2)])
    const before = JSON.stringify(w.all.find((r) => r.event_id === "ret_syn_1"))
    const dry = await releaseHeldEvents(w.c, { reasons: [HOLD], tenantId: T, dryRun: true })
    expect(dry).toMatchObject({ released: 0 })
    expect(dry.by_reason[HOLD]).toMatchObject({ held: 1, released: 0, blocked_revalidation: 1 })
    expect(dry.blocked[0]).toMatchObject({ event_id: "ret_syn_1", detail: "revalidate:credit_exceeds_outstanding:11.000>7.100" })
    expect(JSON.stringify(w.all.find((r) => r.event_id === "ret_syn_1"))).toBe(before)   // a dry run writes nothing
    const out = await releaseHeldEvents(w.c, { reasons: [HOLD], tenantId: T })
    expect(out.released).toBe(0)
    const after = w.all.find((r) => r.event_id === "ret_syn_1")!
    const { release_blocked, ...restMeta } = after.meta
    expect(release_blocked).toMatchObject({ reason: "credit_exceeds_outstanding", stored: "11.000", outstanding: "7.100" })
    expect({ ...JSON.parse(JSON.stringify(after)), meta: null }).toEqual({ ...JSON.parse(before), meta: null })   // status, reason, payload, depends_on, event_id unchanged
    expect(restMeta).toEqual({})
    const again = await releaseHeldEvents(w.c, { reasons: [HOLD], tenantId: T })
    expect(again.released).toBe(0)
  })

  it("a valid credit is released once; a second held credit that would together exceed the invoice stays held (first wins, whatever the row order)", async () => {
    const w = releaseWorld([heldRet("ret_syn_a", 2), heldRet("ret_syn_b", 2)])
    const out = await releaseHeldEvents(w.c, { reasons: [HOLD], tenantId: T })
    expect(out.event_ids).toEqual(["ret_syn_a"])
    expect(out.by_reason[HOLD]).toMatchObject({ released: 1, blocked_revalidation: 1 })
    expect(w.all.find((r) => r.event_id === "ret_syn_a")).toMatchObject({ status: "pending", last_error_reason: null })
    expect(w.all.find((r) => r.event_id === "ret_syn_b")).toMatchObject({ status: "held", last_error_reason: HOLD })
    expect(w.all.find((r) => r.event_id === "ret_syn_b")!.meta.release_blocked.reason).toBe("credit_exceeds_outstanding")
  })

  it("a closed period blocks with closed_period; a dependent of a blocked row waits (blocked_dependency)", async () => {
    mockPeriod.mockImplementation(async (_c: any, _t: string, type: string) => (type === "order.returned" ? { period_start: "2026-12-01", period_end: "2026-12-31", date: "2026-12-22" } : null))
    const dep = { ...heldRet("ret_syn_2", 1), type: "order.returned", depends_on: ["ret_syn_1"] }
    const w = releaseWorld([heldRet("ret_syn_1", 1), dep])
    const out = await releaseHeldEvents(w.c, { reasons: [HOLD], tenantId: T })
    expect(out.released).toBe(0)
    expect(w.all.find((r) => r.event_id === "ret_syn_1")!.meta.release_blocked).toMatchObject({ reason: "closed_period" })
    // ret_2 is itself in the closed period too: it is blocked by revalidation, never released ahead of the row it waits for.
    expect(out.by_reason[HOLD].blocked_revalidation + out.by_reason[HOLD].blocked_dependency).toBe(2)
  })
})
