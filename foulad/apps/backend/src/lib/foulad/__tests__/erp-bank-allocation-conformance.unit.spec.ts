import fs from "node:fs"
import path from "node:path"
import { buildBankAccountEvent, buildStatementEvent, eventIdFor } from "../erp/purchasing"
import { buildCapturedEvent, buildCustomerEvent, buildDeliveryItemEvent, buildInvoicedEvent, buildProductEvent, erpContractViolation, invoicedEventId } from "../erp/events"
import { classifyResponse } from "../erp/client"
import {
  allocationIdFor, allocationReversedEventId, buildAllocatedEvent, buildAllocationReversedEvent, buildCorrectedEvent, correctedEventId, allocatedEventId, judgeAmounts, moneyOf, pendingDependencies, waitsFor,
} from "../erp/bank-allocation"
import { erpStateOf, foldAllocations, itemsOf, milliOfStored, totalsOf } from "../erp/bank-allocation-state"
import { fils, lineThroughMedusa } from "./erp-mixed-tax-helpers"

/**
 * Core-side producer of the recorded exchange for the ERP bridge (sedra-erp #124, docs/core-contracts/core-exchange-bridge.md; Guardian enable gate,
 * decision 2026-12-22): bank statement allocation through Core's REAL builders (bank account, statement, customer, products, invoices, bank-transfer
 * payments, bank.allocated, bank.allocation_reversed, atomic bank.allocation_corrected), the REAL amount rule (judgeAmounts) and the REAL dependsOn
 * rules (pendingDependencies, waitsFor over the real fold). JSON Lines: a header with `synthetic: true`, then rows with exactly event_id, type,
 * depends_on, envelope, payload. The committed fixture must equal what the code produces now; regenerate on purpose with SEDRA_WRITE_FIXTURES=1.
 * The companion `.expect.json` names what ERP is expected to answer per row, the amounts Core REFUSES before enqueueing (never rows), and the one
 * payload that is NOT emitter output and exists only to exercise ERP's backstop.
 *
 * Provenance, stated plainly: rows come from Core's builder functions and planners, NOT from a dump of a real outbox (no database here). Synthetic ids
 * and amounts only. The consumer half (`feedResults`) feeds an ERP result file back through Core's real classifyResponse, outbox states and read models.
 */
const DIR = path.join(__dirname, "..", "erp", "__tests__", "fixtures")
const EXCHANGE = path.join(DIR, "erp-exchange-bank-allocation.jsonl")
const EXPECT = path.join(DIR, "erp-exchange-bank-allocation.expect.json")
const WRITE = process.env.SEDRA_WRITE_FIXTURES === "1"

const TZ = "Asia/Bahrain"
const TENANT = "tenant_synth_bankalloc"
const ACTOR = { type: "user", id: "synthetic_actor" }
const ENVELOPE = { tenant: TENANT, erp_business: "erpb_synth_bankalloc", actor: { user_id: "synthetic_actor", role: "user" }, correlation_id: "corr_synth_bankalloc_01" }
const DATE = "2026-12-21"

type Row = { event_id: string; type: string; depends_on: string[]; envelope: typeof ENVELOPE; payload: any }
const ok = <T,>(b: any): T => { if (!b.ok) throw new Error(`builder refused: ${b.reason}`); return b.event }

function produce() {
  const rows: Row[] = []
  const exp: any = { exchange: "erp-exchange-bank-allocation", flag: "SEDRA_ERP_BANK_ALLOCATION on (Core); ERP Company.sedra_bank_allocation on", provenance: "Core builder functions, real amount rule and real dependsOn rules over the real fold; not a dump of a real outbox", events: {}, core_refused: [], backstop_not_emitter_output: [], notes: [] }
  const ledger: any[] = [] // the fake outbox the real fold and planners read (everything pending: nothing is applied inside one file)
  let tick = 0
  const emit = (payload: any, dependsOn: string[] = [], expectation: any = { expect_state: "applied" }) => {
    rows.push({ event_id: payload.event_id, type: payload.type, depends_on: dependsOn, envelope: ENVELOPE, payload })
    ledger.push({ id: `erpo_${++tick}`, event_id: payload.event_id, type: payload.type, status: "pending", payload, source_id: payload.allocation_id ?? payload.event_id, last_error_reason: null, actor_id: ACTOR.id, created_at: new Date(Date.UTC(2026, 11, 21, 8, 0, tick)), meta: null })
    exp.events[payload.event_id] = expectation
  }
  const st = (id: string) => ledger.find((r) => r.event_id === id)!.status

  // Masters, in order: customer, delivery item, products, the bank account (ledger account `Bank - <abbr>`: account_name "Bank").
  const customer = ok<any>(buildCustomerEvent({ id: "cus_synth_01", first_name: "Synthetic", last_name: "Customer", metadata: {} }, 1))
  emit(customer)
  emit(buildDeliveryItemEvent(1))
  const SKUS = [["SYN-A", 50], ["SYN-B", 20], ["SYN-C", 30]] as const
  const masters: string[] = []
  for (const [sku] of SKUS) {
    const ev = ok<any>(buildProductEvent({ id: `prod_${sku}`, title: `Synthetic ${sku}`, metadata: {} }, { id: `var_${sku}`, sku, title: "Default", manage_inventory: false }, 1))
    emit(ev); masters.push(ev.event_id)
  }
  const accountId = eventIdFor("bank_account.upserted", TENANT, ACTOR, "bankalloc-account-01")
  emit(buildBankAccountEvent(accountId, { code: "BBK1", account_name: "Bank", bank_name: "Synthetic Bank", is_default: true }))

  // Three exclusive-VAT invoices (50 -> 55.000, 20 -> 22.000, 30 -> 33.000), each paid by a bank transfer (what lands on the statement).
  const pays: string[] = []
  const invoiceIds: string[] = []
  for (const [i, [sku, unit]] of SKUS.entries()) {
    const li = lineThroughMedusa(`ba_i${i}`, sku, 1, unit, "std", false)
    const order = { id: `order_synth_ba_${i + 1}`, currency_code: "bhd", created_at: "2026-12-20T08:00:00Z", customer_id: "cus_synth_01", customer: { first_name: "Synthetic", last_name: "Customer" }, total: li.total, items: [li.item], shipping_methods: [] as any[] }
    const inv: any = buildInvoicedEvent(order, { timeZone: TZ, vatRegistered: true, lineTaxClass: true })
    if (!inv.ok) throw new Error(`invoice held: ${inv.reason}`)
    emit(inv.event, [customer.event_id, "prd_delivery:v1", masters[i]], { expect_state: "applied", amount_fils: fils(li.total) })
    invoiceIds.push(inv.event.event_id)
    const pay = { id: `pay_synth_ba_${i + 1}`, currency_code: "bhd", captured_at: "2026-12-20T10:00:00Z", provider_id: "pp_system_default", captures: [{ id: `cap_ba_${i + 1}`, amount: li.total, created_at: "2026-12-20T10:00:00Z" }] }
    const cap = ok<any>(buildCapturedEvent(pay, order.id, { timeZone: TZ, offlineMethod: "bank_transfer" }))
    emit(cap, [inv.event.event_id], { expect_state: "applied", amount_fils: fils(li.total), provider: "bank_transfer" })
    pays.push(cap.event_id)
  }
  const [PA, PB, PC] = pays
  // The statement: four deposit lines (100, 20, 13, 20). The ERP stores each as a Bank Transaction with transaction_id `<event id>:<index>`.
  const stmtId = eventIdFor("bank.statement_imported", TENANT, ACTOR, "bankalloc-statement-01")
  const amounts = ["100.000", "20.000", "13.000", "20.000"]
  emit(buildStatementEvent(stmtId, { bank_account_code: "BBK1", lines: amounts.map((a, i) => ({ date: "2026-12-20", description: `Synthetic settlement ${i}`, deposit: a })) }), [accountId])
  const lineId = (i: number) => `${stmtId}#${i}`
  const lineMilli = (i: number) => Math.round(Number(amounts[i]) * 1000)
  const lineOf = (i: number) => ({ line_id: lineId(i), statement_event_id: stmtId, amount_milli: lineMilli(i), status: st(stmtId) })

  // The amount rule exactly as the app derives it: the lesser of the line's and the item's remaining, item by item, with the old version of a correction released.
  const plan = async (i: number, itemIds: string[], except?: string) => {
    const fold = await foldAllocations({ raw: async () => ({ rows: ledger.filter((r) => String(r.type).startsWith("bank.alloc")) }) }, TENANT)
    const t = totalsOf(fold, except)
    let room = lineMilli(i) - (t.line.get(lineId(i)) ?? 0)
    const items = itemIds.map((id) => {
      const total = milliOfStored(ledger.find((r) => r.event_id === id)!.payload.amount)
      const remainder = total - (t.item.get(id) ?? 0)
      const amount = Math.min(room, remainder)
      room -= amount
      return { event_id: id, amount, remainder }
    })
    // Never trust the derivation: the real rule must accept exactly these amounts.
    judgeAmounts(lineId(i), lineMilli(i) - (t.line.get(lineId(i)) ?? 0), items)
    return { fold, items: items.map((x) => ({ event_id: x.event_id, amount: moneyOf(x.amount) })) }
  }
  const waits = (fold: Awaited<ReturnType<typeof plan>>["fold"], i: number, itemIds: string[], own: string[] = []) =>
    waitsFor(lineOf(i) && { event_id: stmtId, status: st(stmtId) }, itemIds.map((id) => ({ event_id: id, status: st(id) })), pendingDependencies(fold, lineId(i), itemIds), own)
  const base = (id: string, i: number, items: any[]) => ({ allocation_id: id, bank_account_code: "BBK1", statement_line_id: lineId(i), date: DATE, items, authorized_by_role: "manager" as const })

  return { rows, exp, ledger, emit, plan, waits, base, lineId, lineMilli, lineOf, PA, PB, PC, stmtId, st }
}

async function scenarios() {
  const w = produce()
  const { exp, emit, plan, waits, base, lineId, PA, PB, PC } = w
  const A1 = allocationIdFor(TENANT, ACTOR, "bankalloc-key-01")
  const A2 = allocationIdFor(TENANT, ACTOR, "bankalloc-key-02")
  const A3 = allocationIdFor(TENANT, ACTOR, "bankalloc-key-03")
  const A4 = allocationIdFor(TENANT, ACTOR, "bankalloc-key-04")

  // What Core refuses BEFORE enqueueing (never rows): recorded with the expected code and amount.
  const refused = (caseName: string, line: number, items: { event_id: string; amount: number; remainder: number }[], room: number, expectedReason: string, expectedAmount?: string) => {
    let got: any
    try { judgeAmounts(lineId(line), room, items) } catch (e: any) { got = e.details }
    if (!got || got.reason !== expectedReason) throw new Error(`${caseName}: expected ${expectedReason}, got ${got?.reason}`)
    exp.core_refused.push({ case: caseName, line_id: lineId(line), items: items.map((i) => ({ event_id: i.event_id, amount: moneyOf(i.amount) })), core_code: got.reason, ...(got.expected ? { expected_amount: got.expected } : {}), ...(expectedAmount ? { note: expectedAmount } : {}), sent_to_erp: false })
  }
  // Allocation 1: line 0 (100) takes the whole of PA (55) and PB (22): the line is left partly allocated (23).
  {
    const p = await plan(0, [PA, PB])
    emit(buildAllocatedEvent({ ...base(A1, 0, p.items), note: "Settlement matched to two receipts" }), waits(p.fold, 0, [PA, PB]), { expect_state: "applied", scenario: "allocate_two_vouchers_line_partly_allocated", line_allocated: "77.000", line_remaining: "23.000", items: p.items })
  }
  // Allocation 2: line 1 (20) takes 20 of PC (33): the voucher is left partly allocated (13 left, no clearance date yet).
  {
    const p = await plan(1, [PC])
    emit(buildAllocatedEvent(base(A2, 1, p.items)), waits(p.fold, 1, [PC]), { expect_state: "applied", scenario: "allocate_partial_voucher", line_allocated: "20.000", line_remaining: "0.000", items: p.items })
  }
  // Allocation 3: line 2 (13) takes the remaining 13 of PC: one voucher spread over two lines; now PC is fully allocated.
  {
    const p = await plan(2, [PC])
    emit(buildAllocatedEvent(base(A3, 2, p.items)), waits(p.fold, 2, [PC]), { expect_state: "applied", scenario: "voucher_spread_over_two_lines", line_allocated: "13.000", line_remaining: "0.000", items: p.items })
  }
  // Refusals Core makes now (state: A1 holds 77 of line 0, PC is fully allocated).
  refused("free sub-lesser partial of an open line", 3, [{ event_id: PA, amount: 5000, remainder: 55000 }], 20000, "amount_not_expressible", "the lesser of line 20.000 and voucher 55.000 is 20.000")
  refused("above the voucher's remaining", 3, [{ event_id: PB, amount: 22001, remainder: 22000 }], 20000, "item_over_allocated")
  refused("above the line's remaining", 3, [{ event_id: PA, amount: 20001, remainder: 55000 }], 20000, "line_over_allocated")
  refused("second item falls below the lesser once the first used the room", 0, [{ event_id: PA, amount: 55000, remainder: 55000 }, { event_id: PB, amount: 10000, remainder: 22000 }], 100000, "amount_not_expressible", "after 55.000 the line has 45.000 left and the voucher 22.000: the amount is 22.000")
  // The one payload that is NOT emitter output: it exercises ERP's backstop `bank_alloc_amount_mismatch` (Core never sends it).
  {
    const bad = buildAllocatedEvent(base(allocationIdFor(TENANT, ACTOR, "bankalloc-backstop"), 3, [{ event_id: PA, amount: "5.000" }] as any))
    exp.backstop_not_emitter_output.push({ emitter_output: false, why: "Core refuses this amount as amount_not_expressible before enqueueing; it is spelled out only so the ERP bench can see its own backstop answer 422 bank_alloc_amount_mismatch (the voucher PA is fully allocated, so it would be item_over_allocated here: send it on a fresh business where PA is open)", expect: { http_status: 422, code: "bank_alloc_amount_mismatch" }, payload: bad })
  }
  // Reversal of allocation 2: line 1 and PC's 20 are free again (13 stay on line 2).
  {
    const fold = (await plan(1, [PC], A2)).fold
    const rev = buildAllocationReversedEvent({ allocation_id: A2, reverses: allocatedEventId(A2), reason: "Matched to the wrong line", date: DATE, authorized_by_role: "owner" })
    emit(rev, waits(fold, 1, [PC], [allocatedEventId(A2)]).filter((id) => id !== w.stmtId && id !== PC), { expect_state: "applied", scenario: "reverse", line_allocated: "0.000", line_remaining: "20.000" })
  }
  // ATOMIC correction of allocation 1: the new version replaces the whole allocation in one event (PB released, PA kept): never a reversal plus a new allocation.
  {
    const p = await plan(0, [PA], A1)
    const ev = buildCorrectedEvent({ ...base(A1, 0, p.items), version: 2, reason: "Second receipt belongs to another settlement" })
    emit(ev, waits(p.fold, 0, [PA], [allocatedEventId(A1)]), { expect_state: "applied", scenario: "atomic_correct", line_allocated: "55.000", line_remaining: "45.000", released: [PB], items: p.items })
  }
  // A new allocation behind the reversal and the correction: line 3 (20) takes 20 of PB (22), which the correction just released. It waits for the pending release (B3).
  {
    const p = await plan(3, [PB])
    const deps = waits(p.fold, 3, [PB])
    if (!deps.includes(correctedEventId(A1, 2))) throw new Error("the allocation behind a pending correction must depend on it")
    emit(buildAllocatedEvent(base(A4, 3, p.items)), deps, { expect_state: "applied", scenario: "allocate_behind_pending_correction", line_allocated: "20.000", line_remaining: "0.000", items: p.items })
  }
  // A second correction of allocation 1 (version 3): back to both receipts is NOT possible because PB is now on line 3 (2 left): the rule derives the lesser.
  {
    const p = await plan(0, [PA, PB], A1)
    const ev = buildCorrectedEvent({ ...base(A1, 0, p.items), version: 3, reason: "Take what is left of the second receipt" })
    emit(ev, waits(p.fold, 0, [PA, PB], [correctedEventId(A1, 2)]), { expect_state: "applied", scenario: "atomic_correct_v3", line_allocated: "57.000", line_remaining: "43.000", items: p.items })
  }
  return w
}

const jsonl = (rows: Row[]) => [JSON.stringify({ exchange: 1, synthetic: true, source: "sfoulad/sedra foulad/apps/backend erp-bank-allocation-conformance.unit.spec.ts: Core builders, real amount rule and dependsOn planners over the real fold, flag on; not an outbox dump; synthetic" }), ...rows.map((r) => JSON.stringify(r))].join("\n") + "\n"

// The harness rules of core-exchange-bridge.md section 1, checked here as well (the ERP checker tools/core-exchange-check.py is the authority).
function harnessProblems(text: string): string[] {
  const out: string[] = []
  const lines = text.split("\n"); if (lines.pop() !== "") out.push("no trailing newline")
  const head = JSON.parse(lines[0])
  if (head.synthetic !== true || head.exchange !== 1) out.push("header")
  const seen = new Set<string>()
  for (const [i, l] of lines.slice(1).entries()) {
    if (!l || Buffer.byteLength(l) > 1_000_000) out.push(`row ${i}: empty or too large`)
    const r = JSON.parse(l)
    if (Object.keys(r).sort().join() !== "depends_on,envelope,event_id,payload,type") out.push(`row ${i}: keys`)
    if (!/^[A-Za-z0-9_.:-]{8,96}$/.test(r.event_id) || r.event_id !== r.payload.event_id || r.type !== r.payload.type) out.push(`row ${i}: ids`)
    if (seen.has(r.event_id)) out.push(`row ${i}: duplicate`)
    if (r.depends_on.length > 50 || new Set(r.depends_on).size !== r.depends_on.length) out.push(`row ${i}: depends_on size or repeat`)
    for (const d of r.depends_on) if (!seen.has(d) || d === r.event_id) out.push(`row ${i}: depends_on ${d} not earlier`)
    seen.add(r.event_id)
    if (/secret|password|token|api.?key|private.?key|signing.?key|signature|authorization|credential|bearer/i.test(Object.keys(r.payload).join(" ") + Object.keys(r.envelope).join(" "))) out.push(`row ${i}: credential-looking key`)
  }
  return out
}

/**
 * The consumer half: an ERP result file (one `{ event_id, http_status, body }` per row) fed through Core's real classifyResponse and outbox states,
 * then Core's own read model of the lines compared with the `line_allocated` / `line_remaining` ERP reports. Returns the disagreements.
 */
export async function feedResults(rows: Row[], results: { event_id: string; http_status: number | null; body: any }[]) {
  const byId = new Map(results.map((r) => [r.event_id, r]))
  const outbox: any[] = []
  const problems: string[] = []
  let tick = 0
  for (const r of rows) {
    const res = byId.get(r.event_id)
    if (!res) { problems.push(`${r.event_id}: no result`); continue }
    if (res.http_status === null) continue // never sent (a dependency was not applied)
    const o = classifyResponse(res.http_status, res.body)
    const status = o.kind === "applied" ? "applied" : o.kind === "permanent" ? "failed_permanent" : "pending"
    if (!String(r.type).startsWith("bank.alloc")) continue
    outbox.push({ id: `erpo_${++tick}`, event_id: r.event_id, type: r.type, status, payload: r.payload, source_id: r.payload.allocation_id, last_error_reason: o.kind === "permanent" ? `${o.reason}${(o as any).code ? `:${(o as any).code}` : ""}` : null, actor_id: "synthetic_actor", created_at: new Date(Date.UTC(2026, 11, 21, 9, 0, tick)), meta: null })
    const reported = res.body?.result
    if (o.kind === "applied" && reported?.statement_line_id) {
      const fold = await foldAllocations({ raw: async () => ({ rows: outbox }) }, TENANT)
      const t = totalsOf(fold)
      const lineTotal = Number(reported.line_allocated) * 1000 + Number(reported.line_remaining) * 1000
      const mine = t.line.get(reported.statement_line_id) ?? 0
      if (Math.round(Number(reported.line_allocated) * 1000) !== mine) problems.push(`${r.event_id}: Core holds ${moneyOf(mine)} on ${reported.statement_line_id}, ERP reports ${reported.line_allocated} of ${moneyOf(lineTotal)}`)
    }
  }
  return { problems, outbox: outbox.map((o) => ({ event_id: o.event_id, erp_state: erpStateOf(o), status: o.status, last_error_reason: o.last_error_reason })) }
}

describe("Core bank allocation conformance exchange for the ERP recorded-exchange bridge", () => {
  let w: Awaited<ReturnType<typeof scenarios>>
  let text = "", expText = ""
  beforeAll(async () => { w = await scenarios(); text = jsonl(w.rows); expText = JSON.stringify(w.exp, null, 2) + "\n" })

  it("is well formed under the bridge format and every payload passes Core's own contract mirror", () => {
    expect(harnessProblems(text)).toEqual([])
    for (const r of w.rows) expect(erpContractViolation(r.payload)).toBeNull()
    expect(w.rows.filter((r) => r.type === "bank.allocated")).toHaveLength(4)
    expect(w.rows.filter((r) => r.type === "bank.allocation_corrected")).toHaveLength(2)
    expect(w.rows.filter((r) => r.type === "bank.allocation_reversed")).toHaveLength(1)
    // The file carries its own prerequisites: ERP answers unknown_item for a voucher or line it has not seen.
    const types = w.rows.map((r) => r.type)
    for (const t of ["customer.upserted", "product.upserted", "order.invoiced", "payment.captured", "bank_account.upserted", "bank.statement_imported"]) expect(types).toContain(t)
  })
  it("every allocation amount is the lesser of the line's and the item's remaining and no correction is a reversal plus a new allocation", async () => {
    const fold = await foldAllocations({ raw: async () => ({ rows: w.ledger.filter((r) => String(r.type).startsWith("bank.alloc")) }) }, TENANT)
    expect(fold.get(allocationIdFor(TENANT, ACTOR, "bankalloc-key-01"))!.current!.version).toBe(3)
    expect(w.rows.filter((r) => r.type === "bank.allocation_reversed").every((r) => r.payload.allocation_id === allocationIdFor(TENANT, ACTOR, "bankalloc-key-02"))).toBe(true)
    // Line totals Core holds in the end match the expectations of the last event per allocation.
    const t = totalsOf(fold)
    expect(t.line.get(w.lineId(0))).toBe(57000)
    expect(t.line.get(w.lineId(1))).toBeUndefined()
    expect(t.line.get(w.lineId(2))).toBe(13000)
    expect(t.line.get(w.lineId(3))).toBe(20000)
    expect(itemsOf(fold.get(allocationIdFor(TENANT, ACTOR, "bankalloc-key-01"))!.current)).toEqual([{ event_id: w.PA, milli: 55000 }, { event_id: w.PB, milli: 2000 }])
  })
  it("refused amounts leave no row and are recorded with Core's code", () => {
    expect(w.exp.core_refused.map((x: any) => x.core_code)).toEqual(["amount_not_expressible", "item_over_allocated", "line_over_allocated", "amount_not_expressible"])
    expect(w.exp.core_refused[0]).toMatchObject({ expected_amount: "20.000", sent_to_erp: false })
    expect(w.exp.backstop_not_emitter_output[0]).toMatchObject({ emitter_output: false, expect: { code: "bank_alloc_amount_mismatch" } })
    expect(text).not.toContain("bankalloc-backstop")
    expect(text).not.toContain(w.exp.backstop_not_emitter_output[0].payload.allocation_id)
  })
  it("dependsOn: each allocation waits for its statement, its items and the pending earlier events that touch the same line or items", () => {
    const dep = (id: string) => w.rows.find((r) => r.event_id === id)!.depends_on
    const A1 = allocationIdFor(TENANT, ACTOR, "bankalloc-key-01"), A4 = allocationIdFor(TENANT, ACTOR, "bankalloc-key-04")
    expect(dep(allocatedEventId(A1))).toEqual(expect.arrayContaining([w.stmtId, w.PA, w.PB]))
    expect(dep(correctedEventId(A1, 2))).toEqual(expect.arrayContaining([allocatedEventId(A1), w.PA]))
    expect(dep(allocatedEventId(A4))).toEqual(expect.arrayContaining([correctedEventId(A1, 2), w.PB]))
    // The reversal of allocation 2 touches neither line 3 nor PB, so nothing waits for it.
    expect(dep(allocatedEventId(A4))).not.toContain(allocationReversedEventId(allocationIdFor(TENANT, ACTOR, "bankalloc-key-02")))
    expect(dep(correctedEventId(A1, 3))).toEqual(expect.arrayContaining([correctedEventId(A1, 2), allocatedEventId(A4)]))
  })
  it("the consumer half: an ERP result file read through classifyResponse reproduces Core's read model; a disagreement is reported", async () => {
    const t = await foldAllocations({ raw: async () => ({ rows: [] }) }, TENANT)
    expect(t.size).toBe(0)
    const results = w.rows.map((r, n) => {
      const e = w.exp.events[r.event_id]
      const body: any = { ok: true, document: `DOC-${n + 1}`, doctype: String(r.type).startsWith("bank.alloc") ? "Bank Transaction" : "Document", event_id: r.event_id, duplicate: false }
      if (String(r.type).startsWith("bank.alloc")) body.result = { allocation_id: r.payload.allocation_id, statement_line_id: r.payload.statement_line_id, line_allocated: e.line_allocated, line_remaining: e.line_remaining }
      return { event_id: r.event_id, http_status: 200, body }
    })
    const good = await feedResults(w.rows, results)
    expect(good.problems).toEqual([])
    expect(good.outbox.every((o) => o.erp_state === "applied")).toBe(true)
    // ERP reporting a different amount than Core holds is a disagreement.
    const bent = results.map((r) => (r.body.result && r.body.result.allocation_id === allocationIdFor(TENANT, ACTOR, "bankalloc-key-01") && r.event_id.endsWith(":v1") ? { ...r, body: { ...r.body, result: { ...r.body.result, line_allocated: "50.000" } } } : r))
    expect((await feedResults(w.rows, bent)).problems.join()).toContain("ERP reports 50.000")
    // A refusal keeps ERP's code on the outbox row and reads as failed.
    const refusedAt = w.rows.findIndex((r) => r.type === "bank.allocated")
    const failed = results.map((r, n) => (n === refusedAt ? { event_id: r.event_id, http_status: 422, body: { ok: false, error: "rejected", code: "bank_alloc_amount_mismatch", detail: "fixed" } } : r))
    const fr = await feedResults(w.rows, failed)
    expect(fr.outbox.find((o) => o.event_id === w.rows[refusedAt].event_id)).toMatchObject({ erp_state: "failed", last_error_reason: expect.stringContaining("bank_alloc_amount_mismatch") })
    // And a real result file, when one is supplied (SEDRA_ERP_EXCHANGE_RESULT=<path>), is fed the same way.
    const file = process.env.SEDRA_ERP_EXCHANGE_RESULT
    if (file) {
      const parsed = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => !l.summary)
      expect((await feedResults(w.rows, parsed)).problems).toEqual([])
    }
  })
  it("matches the committed fixture files (SEDRA_WRITE_FIXTURES=1 regenerates them on purpose)", () => {
    if (WRITE) { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(EXCHANGE, text); fs.writeFileSync(EXPECT, expText) }
    expect(fs.readFileSync(EXCHANGE, "utf8")).toBe(text)
    expect(fs.readFileSync(EXPECT, "utf8")).toBe(expText)
  })
})
