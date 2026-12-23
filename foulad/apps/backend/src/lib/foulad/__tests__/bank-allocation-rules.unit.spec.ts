jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../erp/feed", () => ({ erpFeedStatus: jest.fn() }))
jest.mock("../erp/outbox", () => ({ ...jest.requireActual("../erp/outbox"), erpEligible: jest.fn(async () => ({ ok: true, tenant: { timezone: "Asia/Bahrain" } })), enqueueErpEvent: jest.fn(), findByEventId: jest.fn(async () => null) }))
import { enqueueErpEvent } from "../erp/outbox"
import { getCapability } from "../registry"
import "../capabilities/banking"
import { judgeAmounts, listAllocations, listStatementLines, previewAllocation, recordAllocation } from "../erp/bank-allocation"
import { BANK_ALLOCATION_ENV, bankAllocationEnabled, erpStateOf, foldAllocations, totalsOf } from "../erp/bank-allocation-state"
import { PROBES } from "../production-registry"
import { ENV } from "../production-registry-data"

/** Synthetic cases only. The amount rule is a port of ERP's judge_allocation (sedra-erp bank_allocation_rules.py), compared on random cases. */
const reasonOf = (fn: () => void) => { try { fn(); return null } catch (e: any) { return e.details?.reason as string } }

/** ERP's judge_allocation, amounts only (thousandths), same order of refusals. */
function erpJudge(lineRoom: number, items: { amount: number; remainder: number }[]): string | null {
  let room = lineRoom
  for (const it of items) {
    if (it.amount > it.remainder) return "item_over_allocated"
    if (it.amount > room) return "line_over_allocated"
    if (it.amount !== Math.min(room, it.remainder)) return "amount_not_expressible"
    room -= it.amount
  }
  return null
}

describe("amount rule: the lesser of the line's remaining and the item's remaining", () => {
  const itm = (amount: number, remainder: number, n = 1) => ({ event_id: `pay_order_${n}:captured`, amount, remainder })
  it("accepts exactly the lesser, item by item with the line's room falling", () => {
    expect(reasonOf(() => judgeAmounts("L#0", 100000, [itm(60000, 60000), itm(40000, 70000, 2)]))).toBeNull()
    expect(reasonOf(() => judgeAmounts("L#0", 100000, [itm(100000, 250000)]))).toBeNull()
    expect(reasonOf(() => judgeAmounts("L#0", 100000, [itm(30000, 30000), itm(70000, 90000, 2)]))).toBeNull()
  })
  it("refuses a free sub-lesser partial with amount_not_expressible and the amount to send", () => {
    let details: any
    try { judgeAmounts("L#0", 100000, [itm(10000, 60000)]) } catch (e: any) { details = e.details }
    expect(details).toMatchObject({ reason: "amount_not_expressible", expected: "60.000", line_remaining: "100.000", item_remaining: "60.000", items: ["pay_order_1:captured"] })
    expect(reasonOf(() => judgeAmounts("L#0", 100000, [itm(1, 1000)]))).toBe("amount_not_expressible")
  })
  it("above the lesser keeps the specific over-allocation codes, in ERP's order", () => {
    expect(reasonOf(() => judgeAmounts("L#0", 100000, [itm(60001, 60000)]))).toBe("item_over_allocated")
    expect(reasonOf(() => judgeAmounts("L#0", 50000, [itm(60000, 90000)]))).toBe("line_over_allocated")
    expect(reasonOf(() => judgeAmounts("L#0", 50000, [itm(60000, 40000)]))).toBe("item_over_allocated")
    expect(reasonOf(() => judgeAmounts("L#0", 0, [itm(1, 1000)]))).toBe("line_over_allocated")
  })
  it("agrees with ERP's judge_allocation on 5000 random allocations", () => {
    let seed = 20261222
    const rnd = (n: number) => { seed = (seed * 1664525 + 1013904223) % 4294967296; return Math.floor((seed / 4294967296) * n) }
    let accepted = 0
    for (let k = 0; k < 5000; k++) {
      const n = 1 + rnd(5)
      const room = rnd(5) === 0 ? 0 : 1 + rnd(200000)
      const items = Array.from({ length: n }, (_v, i) => {
        const remainder = 1 + rnd(150000)
        // Half the cases follow the rule so that acceptance is exercised too.
        const amount = rnd(2) === 0 ? remainder : 1 + rnd(160000)
        return { event_id: `pay_order_${i}:captured`, amount, remainder }
      })
      // Make acceptance common: rewrite to the lesser sequentially in a third of the cases.
      if (rnd(3) === 0) { let r = room; for (const x of items) { x.amount = Math.max(Math.min(r, x.remainder), 1); r -= x.amount } }
      const mine = reasonOf(() => judgeAmounts("L#0", room, items))
      expect(mine).toBe(erpJudge(room, items))
      if (!mine) accepted++
    }
    expect(accepted).toBeGreaterThan(100)
  })
})

describe("bank allocation flag SEDRA_ERP_BANK_ALLOCATION (default off, fail closed)", () => {
  const saved = process.env[BANK_ALLOCATION_ENV]
  beforeEach(() => { delete process.env[BANK_ALLOCATION_ENV]; (enqueueErpEvent as jest.Mock).mockClear() })
  afterAll(() => { if (saved === undefined) delete process.env[BANK_ALLOCATION_ENV]; else process.env[BANK_ALLOCATION_ENV] = saved })
  const raw = jest.fn(async () => ({ rows: [] }))
  const ctx = (type = "user"): any => ({ container: { resolve: () => ({ raw, transaction: async (f: any) => f({ raw }) }) }, tenantId: "ten_syn1", actor: { type, id: "usr_1", memberships: { ten_syn1: { role: "manager" } } }, idempotencyKey: "approval-key-0001", requestId: "r1" })
  const input = { line_id: "stmt_0123456789abcdef01234567#0", items: [{ event_id: "pay_order_1:captured", amount: "10.000" }] }
  const refusal = async (fn: () => Promise<unknown>) => { try { await fn(); return null } catch (e: any) { return { code: e.code, reason: e.details?.reason } } }

  it("is off unless exactly an on value is set, and is registered with an off probe", () => {
    expect(bankAllocationEnabled({})).toBe(false)
    for (const v of ["", "0", "false", "off", "maybe"]) expect(bankAllocationEnabled({ [BANK_ALLOCATION_ENV]: v })).toBe(false)
    for (const v of ["1", "true", "ON", "yes"]) expect(bankAllocationEnabled({ [BANK_ALLOCATION_ENV]: v })).toBe(true)
    expect(ENV[BANK_ALLOCATION_ENV]?.kind).toBe("activation")
    expect(PROBES[BANK_ALLOCATION_ENV]()).toBe("off")
  })
  it("the three writes refuse preview and handler when unset, and enqueue nothing", async () => {
    for (const [name, kind] of [["finance.bank.allocate", "allocate"], ["finance.bank.allocation.correct", "correct"], ["finance.bank.allocation.reverse", "reverse"]] as const) {
      const cap: any = getCapability(name)
      expect(cap.humanApproval).toBe(true)
      expect(await refusal(() => cap.preview(ctx(), input))).toEqual({ code: "conflict", reason: "bank_allocation_disabled" })
      expect(await refusal(() => cap.handler(ctx(), input))).toEqual({ code: "conflict", reason: "bank_allocation_disabled" })
      expect(await refusal(() => previewAllocation(ctx(), kind, input, {}))).toEqual({ code: "conflict", reason: "bank_allocation_disabled" })
      expect(await refusal(() => recordAllocation(ctx(), kind, input, {}))).toEqual({ code: "conflict", reason: "bank_allocation_disabled" })
    }
    expect(enqueueErpEvent).not.toHaveBeenCalled()
    expect(raw).not.toHaveBeenCalled()
  })
  it("both reads answer available false while it is off", async () => {
    expect(await listStatementLines(ctx().container, "ten_syn1", {}, {})).toMatchObject({ available: false, reason: "bank_allocation_disabled", lines: [] })
    expect(await listAllocations(ctx().container, "ten_syn1", {}, {})).toMatchObject({ available: false, reason: "bank_allocation_disabled", allocations: [] })
  })
  it("an AI proposal must bind the version it saw and a fixed date (N1)", async () => {
    const on = { [BANK_ALLOCATION_ENV]: "1" } as NodeJS.ProcessEnv
    const correct = { allocation_id: "alc_" + "a".repeat(24), items: input.items, reason: "Wrong item" }
    expect(await refusal(() => previewAllocation(ctx("api_client"), "correct", { ...correct, date: "2026-12-20" }, on))).toEqual({ code: "invalid_input", reason: undefined })
    expect(await refusal(() => previewAllocation(ctx("api_client"), "correct", { ...correct, version: 1 }, on))).toEqual({ code: "invalid_input", reason: undefined })
    expect(await refusal(() => previewAllocation(ctx("api_client"), "reverse", { allocation_id: correct.allocation_id, reason: "x", version: 1 }, on))).toEqual({ code: "invalid_input", reason: undefined })
    expect(await refusal(() => previewAllocation(ctx("api_client"), "allocate", input, on))).toEqual({ code: "invalid_input", reason: undefined })
    // A person is not bound: version and date stay optional for a direct human call (Apple's v1 shapes).
    expect(await refusal(() => previewAllocation(ctx("user"), "allocate", input, on))).toMatchObject({ reason: "unknown_line" })
  })
})

describe("failed and held allocations are visible and keep their ids and capacity", () => {
  const row = (over: any) => ({ id: `erpo_${Math.random()}`, status: "applied", last_error_reason: null, actor_id: "u1", created_at: new Date("2026-12-21T10:00:00Z"), meta: null, source_id: null, depends_on: [], ...over })
  const AID = "alc_" + "b".repeat(24)
  const v1 = (over: any = {}) => row({ event_id: `alloc_${AID}:v1`, type: "bank.allocated", source_id: AID, payload: { allocation_id: AID, bank_account_code: "B1", statement_line_id: "stmt_0123456789abcdef01234567#0", items: [{ event_id: "pay_order_1:captured", amount: "60.000" }] }, ...over })
  const held = (version: number, reason = "closed_period") => row({ event_id: `alloc_${AID}:v${version}`, type: "bank.allocation_corrected", status: "skipped", source_id: AID, last_error_reason: reason, payload: { event_id: `alloc_${AID}:v${version}`, type: "bank.allocation_corrected", source_id: AID, skipped: reason } })
  const db = (rows: any[]) => ({ raw: async () => ({ rows }) })
  const on = { [BANK_ALLOCATION_ENV]: "1" } as NodeJS.ProcessEnv
  const container = (rows: any[]) => ({ resolve: () => db(rows) })

  it("a failed v1 is listed with erp_state failed and ERP's code, and frees no hidden capacity", async () => {
    const out: any = await listAllocations(container([v1({ status: "failed_permanent", last_error_reason: "rejected:line_over_allocated" })]), "ten", {}, on)
    expect(out.allocations).toHaveLength(1)
    expect(out.allocations[0]).toMatchObject({ allocation_id: AID, state: "failed", erp_state: "failed", code: "line_over_allocated", attention: "failed" })
    expect(out.allocations[0].history[0]).toMatchObject({ erp_state: "failed", code: "line_over_allocated" })
    expect((await listAllocations(container([v1({ status: "failed_permanent" })]), "ten", { state: "failed" }, on) as any).count).toBe(1)
    expect((await listAllocations(container([v1({ status: "failed_permanent" })]), "ten", { state: "active" }, on) as any).count).toBe(0)
  })
  it("a held v2 (payload stripped) is grouped by source_id, counts in max_version and reads as held with period_closed", async () => {
    const m = await foldAllocations(db([v1(), held(2)]) as any, "ten")
    const g = m.get(AID)!
    expect(g.current?.version).toBe(1)
    expect(g.max_version).toBe(2)
    expect(g.held_events).toEqual([`alloc_${AID}:v2`])
    expect(totalsOf(m).item.get("pay_order_1:captured")).toBe(60000)
    expect(erpStateOf(g.rows[1])).toBe("held")
    const out: any = await listAllocations(container([v1(), held(2)]), "ten", {}, on)
    expect(out.allocations[0]).toMatchObject({ version: 1, state: "active", attention: "held", erp_state: "held", code: "period_closed" })
  })
  it("a held v1 only (payload stripped) is listed as held", async () => {
    const only = row({ event_id: `alloc_${AID}:v1`, type: "bank.allocated", status: "skipped", source_id: AID, last_error_reason: "closed_period", payload: { event_id: `alloc_${AID}:v1`, source_id: AID, skipped: "closed_period" } })
    const out: any = await listAllocations(container([only]), "ten", {}, on)
    expect(out.allocations[0]).toMatchObject({ state: "held", attention: "held", code: "period_closed" })
  })
  it("a correction or reversal on a held allocation, and a new allocation on its line, are refused as allocation_held, never silently dropped", async () => {
    const d = db([v1(), held(2)])
    const lineRows = { account: "B1", line: JSON.stringify({ date: "2026-12-01", deposit: 100 }), status: "applied" }
    const raw = async (sql: string) => (/bank\.statement_imported/.test(sql) ? { rows: [lineRows] } : { rows: [v1(), held(2)] })
    void d
    const c = { container: { resolve: () => ({ raw, transaction: async (f: any) => f({ raw }) }) }, tenantId: "ten", actor: { type: "user", id: "u1", memberships: { ten: { role: "manager" } } }, idempotencyKey: "approval-key-0001", requestId: "r" } as any
    const refusal = async (fn: () => Promise<unknown>) => { try { await fn(); return null } catch (e: any) { return e.details?.reason ?? String(e.stack).slice(0, 400) } }
    expect(await refusal(() => previewAllocation(c, "correct", { allocation_id: AID, items: [{ event_id: "pay_order_1:captured", amount: "60.000" }], reason: "x" }, on))).toBe("allocation_held")
    expect(await refusal(() => previewAllocation(c, "reverse", { allocation_id: AID, reason: "x" }, on))).toBe("allocation_held")
    expect(await refusal(() => previewAllocation(c, "allocate", { line_id: "stmt_0123456789abcdef01234567#0", items: [{ event_id: "pay_order_2:captured", amount: "10.000" }] }, on))).toBe("allocation_held")
  })
})
