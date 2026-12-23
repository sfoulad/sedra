import { erpContractViolation } from "../erp/events"
import {
  allocatedEventId, allocationIdFor, allocationReversedEventId, buildAllocatedEvent, buildAllocationReversedEvent, buildCorrectedEvent, correctedEventId, foldAllocations, itemDirection,
  milliOf, moneyOf, parseLineId, totalsOf,
} from "../erp/bank-allocation"

const actor = { type: "user", id: "u1" }
const AID = allocationIdFor("ten_1", actor, "key-12345678")
const LINE = "stmt_0123456789abcdef01234567:imported#3"
const base = { allocation_id: AID, bank_account_code: "BBK1", statement_line_id: LINE, date: "2026-12-21", authorized_by_role: "manager" as const }
const items = [{ event_id: "pay_order_1:captured", amount: "60" }, { event_id: "pay_order_2:captured", amount: "40.5" }]

describe("bank allocation contract builders", () => {
  it("assigns alc_ ids and deterministic event ids of at most 90 characters", () => {
    expect(AID).toMatch(/^alc_[0-9a-f]{24}$/)
    expect(allocationIdFor("ten_1", actor, "key-12345678")).toBe(AID)
    expect(allocationIdFor("ten_1", actor, "key-87654321")).not.toBe(AID)
    expect(allocationIdFor("ten_2", actor, "key-12345678")).not.toBe(AID)
    expect(allocatedEventId(AID)).toBe(`alloc_${AID}:v1`)
    expect(correctedEventId(AID, 12)).toBe(`alloc_${AID}:v12`)
    expect(allocationReversedEventId(AID)).toBe(`alloc_${AID}:reversed`)
    for (const e of [allocatedEventId(AID), correctedEventId(AID, 999), allocationReversedEventId(AID)]) expect(e.length).toBeLessThanOrEqual(90)
  })
  it("bank.allocated: exact decimal strings, partial matching shape", () => {
    const ev: any = buildAllocatedEvent({ ...base, items, note: " Paid  by <b>card</b> " })
    expect(ev).toMatchObject({ type: "bank.allocated", event_id: `alloc_${AID}:v1`, items: [{ event_id: "pay_order_1:captured", amount: "60.000" }, { event_id: "pay_order_2:captured", amount: "40.500" }], authorized_by_role: "manager" })
    expect(ev.note).toBe("Paid by b card /b")
    expect(erpContractViolation(ev)).toBeNull()
  })
  it("refuses bad amounts with machine codes", () => {
    const code = (amount: string) => { try { buildAllocatedEvent({ ...base, items: [{ event_id: "pay_order_1:captured", amount }] }) } catch (e: any) { return e.details?.reason } }
    expect(code("1.2345")).toBe("too_many_decimals")
    expect(code("0")).toBe("invalid_amount")
    expect(code("-1")).toBe("invalid_amount")
    expect(code("abc")).toBe("invalid_amount")
    expect(code("")).toBe("invalid_amount")
    expect(milliOf("12.5", "x")).toBe(12500)
    expect(moneyOf(12500)).toBe("12.500")
    expect(moneyOf(5)).toBe("0.005")
  })
  it("item list limits: 1 to 50, distinct", () => {
    const many = (n: number) => Array.from({ length: n }, (_v, i) => ({ event_id: `pay_order_${i}:captured`, amount: "1.000" }))
    expect(() => buildAllocatedEvent({ ...base, items: many(50) })).not.toThrow()
    expect(() => buildAllocatedEvent({ ...base, items: many(51) })).toThrow(/1 to 50/)
    expect(() => buildAllocatedEvent({ ...base, items: [] })).toThrow(/1 to 50/)
    expect(() => buildAllocatedEvent({ ...base, items: [items[0], items[0]] })).toThrow(/distinct/)
  })
  it("mirrors identifier rules", () => {
    expect(() => buildAllocatedEvent({ ...base, items, statement_line_id: "nohash" })).toThrow(/statement_line_id/)
    expect(() => buildAllocatedEvent({ ...base, items, statement_line_id: "stmt_0123456789abcdef01234567:imported#500" })).toThrow(/statement_line_id/)
    expect(() => buildAllocatedEvent({ ...base, items, allocation_id: "alloc_x" })).toThrow(/allocation_id/)
    expect(() => buildAllocatedEvent({ ...base, items, authorized_by_role: "viewer" as any })).toThrow(/authorized_by_role/)
    expect(() => buildAllocatedEvent({ ...base, items, date: "2026-02-31" })).toThrow(/date/)
    expect(erpContractViolation({ ...buildAllocatedEvent({ ...base, items }), extra: 1 })).toMatch(/unknown field/)
    expect(erpContractViolation({ ...buildAllocatedEvent({ ...base, items }), event_id: `alloc_${AID}:v2` })).toMatch(/event_id/)
    expect(parseLineId(LINE)).toEqual({ statementEventId: "stmt_0123456789abcdef01234567:imported", index: 3 })
    expect(parseLineId("x#1")).toBeNull()
  })
  it("corrections are one event with ordered versions and a supersedes link", () => {
    const v2: any = buildCorrectedEvent({ ...base, items, version: 2, reason: "Wrong item" })
    expect(v2).toMatchObject({ type: "bank.allocation_corrected", event_id: `alloc_${AID}:v2`, version: 2, supersedes: `alloc_${AID}:v1`, reason: "Wrong item" })
    const v3: any = buildCorrectedEvent({ ...base, items, version: 3, reason: "Again" })
    expect(v3.supersedes).toBe(`alloc_${AID}:v2`)
    expect(erpContractViolation(v3)).toBeNull()
    expect(() => buildCorrectedEvent({ ...base, items, version: 1, reason: "x" })).toThrow(/version/)
    expect(() => buildCorrectedEvent({ ...base, items, version: 2, reason: "" })).toThrow(/reason/)
    expect(erpContractViolation({ ...v3, supersedes: `alloc_${AID}:v1` })).toMatch(/supersedes/)
    expect(erpContractViolation({ ...v3, version: 4 })).toMatch(/event_id/)
  })
  it("reversal names the version it reverses; the event id is replay-stable", () => {
    const ev: any = buildAllocationReversedEvent({ allocation_id: AID, reverses: `alloc_${AID}:v2`, reason: "Duplicate", date: "2026-12-21", authorized_by_role: "owner" })
    expect(ev).toEqual({ type: "bank.allocation_reversed", event_id: `alloc_${AID}:reversed`, allocation_id: AID, reverses: `alloc_${AID}:v2`, reason: "Duplicate", date: "2026-12-21", authorized_by_role: "owner" })
    expect(() => buildAllocationReversedEvent({ allocation_id: AID, reverses: "alloc_other:v1", reason: "x", date: "2026-12-21", authorized_by_role: "owner" })).toThrow(/reverses/)
    expect(() => buildAllocationReversedEvent({ allocation_id: AID, reverses: `alloc_${AID}:v1`, reason: " ", date: "2026-12-21", authorized_by_role: "owner" })).toThrow(/reason/)
  })
  it("item direction: receipts are deposits, payments out and reversals of receipts are withdrawals", () => {
    for (const t of ["payment.captured", "deposit.received", "payout.settled"]) expect(itemDirection(t)).toBe("deposit")
    for (const t of ["payment.refunded", "chargeback.opened", "expense.recorded", "purchase.paid", "payment.reversed"]) expect(itemDirection(t)).toBe("withdrawal")
  })
})

describe("allocation fold", () => {
  const row = (over: any) => ({ id: `erpo_${Math.random()}`, status: "applied", last_error_reason: null, actor_id: "u1", created_at: new Date("2026-12-21T10:00:00Z"), meta: null, ...over })
  const allocated = (id: string, line: string, its: [string, string][], over: any = {}) => row({ event_id: `alloc_${id}:v1`, type: "bank.allocated", payload: { allocation_id: id, bank_account_code: "B", statement_line_id: line, items: its.map(([e, a]) => ({ event_id: e, amount: a })) }, ...over })
  const corrected = (id: string, line: string, v: number, its: [string, string][], over: any = {}) => row({ event_id: `alloc_${id}:v${v}`, type: "bank.allocation_corrected", payload: { allocation_id: id, version: v, bank_account_code: "B", statement_line_id: line, items: its.map(([e, a]) => ({ event_id: e, amount: a })) }, ...over })
  const db = (rows: any[]) => ({ raw: async () => ({ rows }) })

  it("the latest live version is in force whatever the row order; dead letters never count", async () => {
    const m = await foldAllocations(db([
      corrected("alc_a", "L#0", 3, [["i1", "30.000"]]), allocated("alc_a", "L#0", [["i1", "60.000"]]), corrected("alc_a", "L#0", 2, [["i1", "50.000"]]),
      corrected("alc_a", "L#0", 4, [["i1", "5.000"]], { status: "failed_permanent" }),
    ]) as any, "ten")
    const g = m.get("alc_a")!
    expect(g.current?.version).toBe(3)
    expect(g.max_version).toBe(4)
    expect(g.versions.map((v) => v.version)).toEqual([1, 2, 3, 4])
    expect(totalsOf(m).line.get("L#0")).toBe(30000)
  })
  it("a reversal releases the line and the items; a failed reversal does not", async () => {
    const rev = (id: string, status = "applied") => row({ event_id: `alloc_${id}:reversed`, type: "bank.allocation_reversed", status, payload: { allocation_id: id, reverses: `alloc_${id}:v1`, reason: "x" } })
    const live = await foldAllocations(db([allocated("alc_b", "L#1", [["i2", "10.000"]]), rev("alc_b")]) as any, "ten")
    expect(live.get("alc_b")!.reversed).toBe(true)
    expect(totalsOf(live).line.get("L#1")).toBeUndefined()
    const dead = await foldAllocations(db([allocated("alc_b", "L#1", [["i2", "10.000"]]), rev("alc_b", "failed_permanent")]) as any, "ten")
    expect(dead.get("alc_b")!.reversed).toBe(false)
    expect(totalsOf(dead).item.get("i2")).toBe(10000)
  })
  it("partial matching: totals add up per line and per item; one allocation can be left out (a correction releases its old version)", async () => {
    const m = await foldAllocations(db([allocated("alc_c", "L#2", [["i1", "60.000"], ["i2", "10.000"]]), allocated("alc_d", "L#2", [["i2", "5.500"]])]) as any, "ten")
    const t = totalsOf(m)
    expect(t.line.get("L#2")).toBe(75500)
    expect(t.item.get("i2")).toBe(15500)
    expect(t.lineAllocations.get("L#2")).toEqual(["alc_c", "alc_d"])
    const without = totalsOf(m, "alc_c")
    expect(without.line.get("L#2")).toBe(5500)
    expect(without.item.get("i1")).toBeUndefined()
  })
})
