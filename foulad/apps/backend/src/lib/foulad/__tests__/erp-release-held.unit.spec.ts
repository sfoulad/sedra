// Synthetic data only (fixtures/erp-contract-events.json is synthetic). Nothing here calls the ERP or a database.
jest.mock("../../../modules/erp", () => ({ ERP_MODULE: "erp" }))
const mockSync = jest.fn()
const mockEligible = jest.fn()
jest.mock("../erp/outbox", () => ({ erpSyncEnabled: (...a: any[]) => mockSync(...a), erpEligible: (...a: any[]) => mockEligible(...a) }))
import fs from "node:fs"
import path from "node:path"
import { holdReasonOf, releaseHeldEvents } from "../erp/release-held"

const fx = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "erp-contract-events.json"), "utf8"))
const T1 = "ten_synthetic_1", T2 = "ten_synthetic_2"
const NEW_WIRE = "erp_amount_cancel_unconfirmed"

function world(initial: any[]) {
  const rows = initial.map((r, i) => ({ id: `erpo_${i}`, deleted_at: null, depends_on: [], meta: null, attempts: 3, created_at: new Date(2026, 11, 1, 0, i), ...r }))
  const match = (r: any, f: any) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
  const c = {
    resolve: (k: string) => k === "erp"
      ? {
        listErpOutboxEvents: async (f: any, o: any) => rows.filter((r) => match(r, f)).sort((a, b) => a.created_at - b.created_at).slice(0, o?.take ?? 1000),
        updateErpOutboxEvents: async (u: any[]) => { for (const x of u) Object.assign(rows.find((r) => r.id === x.id)!, x) },
      }
      : { raw: async (_sql: string, [now, meta, id, tenant]: any[]) => {
        const r = rows.find((x) => x.id === id && x.tenant_id === tenant && x.status === "held")
        if (!r) return { rows: [] }
        Object.assign(r, { status: "pending", attempts: 0, next_attempt_at: now, last_error_reason: null, meta: JSON.parse(meta) })
        return { rows: [{ event_id: r.event_id }] }
      } },
  }
  return { rows, c, by: (id: string) => rows.find((r) => r.event_id === id)! }
}
const held = (event_id: string, payload: any, extra: any = {}) => ({ event_id, tenant_id: T1, type: payload.type, payload, status: "held", last_error_reason: NEW_WIRE, ...extra })
const cust = { ...fx["customer.upserted"] }
const cap = { ...fx["payment.captured"] }

beforeEach(() => { mockSync.mockReset().mockReturnValue(true); mockEligible.mockReset().mockResolvedValue({ ok: true }) })

describe("releaseHeldEvents (synthetic)", () => {
  it("has no default allowlist: an empty or missing reasons list is refused", async () => {
    const w = world([held(cust.event_id, cust)])
    await expect(releaseHeldEvents(w.c, { reasons: [] })).rejects.toThrow(/reasons/)
    await expect(releaseHeldEvents(w.c, { reasons: undefined as any })).rejects.toThrow(/reasons/)
    expect(w.rows[0].status).toBe("held")
  })

  it("does nothing when erp_sync is off, and never reads a row", async () => {
    mockSync.mockReturnValue(false)
    const w = world([held(cust.event_id, cust)])
    const r = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })
    expect(r).toMatchObject({ skipped: "erp_sync_off", released: 0 })
    expect(w.rows[0].status).toBe("held")
  })

  it("releases only the named reason; other held reasons stay held", async () => {
    const w = world([held(cust.event_id, cust), held(cap.event_id, cap, { last_error_reason: "erp_booking_unconfirmed" })])
    const r = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE], tenantId: T1 })
    expect(r.event_ids).toEqual([cust.event_id])
    expect(w.by(cust.event_id)).toMatchObject({ status: "pending", attempts: 0, last_error_reason: null })
    expect(w.by(cust.event_id).meta.released).toMatchObject({ from: NEW_WIRE })
    expect(w.by(cap.event_id).status).toBe("held")
    expect(r.by_reason[NEW_WIRE]).toMatchObject({ held: 1, released: 1 })
  })

  it("is tenant-scoped", async () => {
    const w = world([held(cust.event_id, cust, { tenant_id: T2 })])
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE], tenantId: T1 })).released).toBe(0)
    expect(w.rows[0].status).toBe("held")
  })

  it("keeps a row held when its stored payload fails the contract, and records why (a provisional stub never ships)", async () => {
    const stub = { event_id: "mov_synthetic_1", type: "inventory.movement", source_id: "ord_1", held: "wire_unconfirmed" }
    const w = world([held(stub.event_id, stub, { last_error_reason: "wire_unconfirmed" }), held(cust.event_id, { ...cust, surprise: 1 })])
    const r = await releaseHeldEvents(w.c, { reasons: ["wire_unconfirmed", NEW_WIRE] })
    expect(r.released).toBe(0)
    expect(w.rows.every((x) => x.status === "held")).toBe(true)
    expect(w.rows[0].meta.release_blocked.detail).toMatch(/./)
    expect(w.rows[1].meta.release_blocked.detail).toMatch(/unknown field/)
    expect(r.blocked.map((b) => b.detail)).toEqual(expect.arrayContaining([expect.stringMatching(/^contract:/)]))
    expect(r.by_reason[NEW_WIRE].blocked_contract).toBe(1)
  })

  it("respects depends_on: a dependant waits while its dependency is held, and goes with it once the dependency is released", async () => {
    const dep = held(cust.event_id, cust, { last_error_reason: "erp_booking_unconfirmed" })
    const child = held(cap.event_id, cap, { depends_on: [cust.event_id] })
    const w = world([dep, child])
    const blocked = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })
    expect(blocked.released).toBe(0)
    expect(blocked.by_reason[NEW_WIRE].blocked_dependency).toBe(1)
    expect(w.by(cap.event_id).status).toBe("held")
    const both = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE, "erp_booking_unconfirmed"] })
    expect(both.event_ids.sort()).toEqual([cap.event_id, cust.event_id].sort())
  })

  it("a dependency that is not held (applied, pending or absent from the outbox) does not block", async () => {
    const w = world([{ ...held("cus_applied:v1", cust), status: "applied" }, held(cap.event_id, cap, { depends_on: ["cus_applied:v1", "cus_missing:v1"] })])
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })).event_ids).toEqual([cap.event_id])
  })

  it("does not release a dependant of a dependency that fails the contract", async () => {
    const w = world([held(cust.event_id, { ...cust, extra: 1 }), held(cap.event_id, cap, { depends_on: [cust.event_id] })])
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })).released).toBe(0)
  })

  it("dry run returns counts per reason and changes nothing (no row, no meta)", async () => {
    const w = world([held(cust.event_id, cust), held(cap.event_id, cap, { last_error_reason: "erp_booking_unconfirmed" }), held("x_bad", { ...cust, event_id: "short" })])
    const before = JSON.stringify(w.rows)
    const r = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE, "erp_booking_unconfirmed"], dryRun: true })
    expect(r.dry_run).toBe(true)
    expect(r.by_reason[NEW_WIRE]).toMatchObject({ held: 2, released: 1, blocked_contract: 1 })
    expect(r.by_reason["erp_booking_unconfirmed"]).toMatchObject({ held: 1, released: 1 })
    expect(JSON.stringify(w.rows)).toBe(before)
  })

  it("is idempotent: a second call releases nothing and a lost race moves a row once", async () => {
    const w = world([held(cust.event_id, cust)])
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })).released).toBe(1)
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })).released).toBe(0)
    // Race: the row is released by someone else between the read and the guarded update.
    const w2 = world([held(cust.event_id, cust)])
    const list = w2.c.resolve("erp").listErpOutboxEvents
    w2.c.resolve = ((orig) => (k: string) => k === "erp" ? { ...orig(k), listErpOutboxEvents: async (...a: any[]) => { const out = await list(...a); w2.rows[0].status = "pending"; return out } } : orig(k))(w2.c.resolve)
    expect((await releaseHeldEvents(w2.c, { reasons: [NEW_WIRE] })).released).toBe(0)
  })

  it("keeps a row held for a tenant that is not eligible", async () => {
    mockEligible.mockResolvedValue({ ok: false, reason: "not_in_plan" })
    const w = world([held(cust.event_id, cust)])
    const r = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })
    expect(r.released).toBe(0)
    expect(r.by_reason[NEW_WIRE].blocked_tenant).toBe(1)
  })

  it("honours the type filter and the limit", async () => {
    const w = world([held(cust.event_id, cust), held(cap.event_id, cap)])
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE], types: ["payment.captured"] })).event_ids).toEqual([cap.event_id])
    const w2 = world([held(cust.event_id, cust), held(cap.event_id, cap)])
    expect((await releaseHeldEvents(w2.c, { reasons: [NEW_WIRE], limit: 1 })).released).toBe(1)
  })

  it("reads the hold reason from the row", () => {
    expect(holdReasonOf({ last_error_reason: "a" })).toBe("a")
    expect(holdReasonOf({ meta: { held_reason: "b" } })).toBe("b")
    expect(holdReasonOf({})).toBeNull()
  })
})

describe("accounting.release_held capability (synthetic)", () => {
  it("is platform-only, sensitive (approval) and requires reasons", () => {
    const src = fs.readFileSync(path.join(__dirname, "../capabilities/accounting.ts"), "utf8")
    const block = src.slice(src.indexOf('name: "accounting.release_held"'), src.indexOf("const reportDate"))
    expect(block).toMatch(/action: "sensitive"/)
    expect(block).toMatch(/platformOnly: true/)
    expect(block).toMatch(/feature: "erp_sync"/)
    expect(src).toMatch(/reasons: z\.array\(z\.enum\(HOLD_REASONS\)\)\.min\(1\)/)
  })
})
