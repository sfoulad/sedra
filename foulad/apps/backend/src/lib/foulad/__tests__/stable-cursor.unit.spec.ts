jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { SETTLE_MS, cmpKey, decodeCursor, encodeCursor, nextCursor, pageAfter } from "../stable-cursor"
import { assistant, ctxOf, fakeClock, fakeContainer, run } from "./business-memory-fakes"

/**
 * Stable (database timestamp, id) cursors: no skipped and no repeated records, whatever the app clock says.
 * The fake database stamps rows with its own clock (like the foulad_stamp_db_time trigger).
 */

const HOUR = 3600_000
const T0 = Date.UTC(2026, 10, 30, 9, 0, 0)

function setup(skewMs = 0) {
  const clock = fakeClock(skewMs)
  const f = fakeContainer({ clock })
  const ai = ctxOf(f.c, assistant)
  /** Inserts an activity row the way the database would (or with an explicit timestamp for late commits). */
  let n = 0
  const insert = (o: { at?: number; id?: string } = {}) => {
    const t = new Date(o.at ?? clock.stamp().getTime())
    const row = { id: o.id ?? `bact_${String(++n).padStart(5, "0")}`, tenant_id: "ten_a", entity_type: "memory", action: "write", summary: "x", actor_type: "system", actor_id: "s", channel: "job", created_at: t, updated_at: t, deleted_at: null }
    f.db.foulad_business_activity.push(row)
    return row
  }
  /** Pages through the continuity log with the cursor until has_more is false. */
  const sync = async (cursor = "start", limit = 7) => {
    const ids: string[] = []
    let pages = 0
    for (;;) {
      const r = await run("memory.activity.list", ai, { cursor, limit })
      ids.push(...r.activity.map((a: any) => a.id))
      cursor = r.next_cursor
      if (!r.has_more || ++pages > 500) break
    }
    return { ids, cursor }
  }
  return { ...f, clock, ai, insert, sync }
}

const expectExactlyOnce = (got: string[], want: string[]) => {
  expect(new Set(got).size).toBe(got.length)
  expect([...got].sort()).toEqual([...want].sort())
}

describe("stable cursor: format", () => {
  it("round-trips (timestamp, id, tail) and accepts version-1 brief cursors", () => {
    const c = { t: T0, id: "bact_01", tail: [["bact_02", T0 + 1] as [string, number]] }
    expect(decodeCursor(encodeCursor(c))).toEqual(c)
    const v1 = Buffer.from(JSON.stringify({ v: 1, t: new Date(T0).toISOString() })).toString("base64url")
    expect(decodeCursor(v1)).toEqual({ t: T0, id: "", tail: [] })
    expect(decodeCursor(null)).toBeNull()
  })
  it("rejects malformed cursors instead of silently restarting", () => {
    for (const bad of ["%%%", Buffer.from("{}").toString("base64url"), Buffer.from(JSON.stringify({ v: 2, t: "x", i: "a" })).toString("base64url")]) {
      expect(() => decodeCursor(bad)).toThrow(expect.objectContaining({ code: "invalid_input" }))
    }
  })
  it("orders ties by id in byte order, independent of any database collation", () => {
    const keys = [{ t: 5, id: "b" }, { t: 5, id: "B" }, { t: 5, id: "_a" }, { t: 4, id: "z" }]
    expect([...keys].sort(cmpKey).map((k) => k.id)).toEqual(["z", "B", "_a", "b"])
  })
  it("never advances the watermark past the settle horizon; newer deliveries go to the tail", () => {
    const c = nextCursor(null, [{ t: 10, id: "a" }, { t: 20, id: "b" }, { t: 30, id: "c" }], 20, true)
    expect(c).toEqual({ t: 20, id: "b", tail: [["c", 30]] })
  })
})

describe("stable cursor: continuity log sync (memory.activity.list)", () => {
  it.each([["database clock behind the app", -HOUR], ["database clock ahead of the app", HOUR], ["no skew", 0]])("%s: one full sync returns every record exactly once", async (_l, skew) => {
    const s = setup(skew)
    const rows = Array.from({ length: 30 }, () => s.insert())
    const { ids, cursor } = await s.sync()
    expectExactlyOnce(ids, rows.map((r) => r.id))
    // Nothing new: a later call returns nothing, however far the app clock is from the database clock.
    expect((await run("memory.activity.list", s.ai, { cursor })).activity).toEqual([])
    const more = [s.insert(), s.insert()]
    const next = await s.sync(cursor)
    expectExactlyOnce(next.ids, more.map((r) => r.id))
  })

  it("identical timestamps: a page boundary inside a group of equal timestamps neither skips nor repeats", async () => {
    const s = setup()
    s.insert({ at: T0 - 1 })
    // 23 rows in one millisecond, ids deliberately inserted out of order and in mixed case.
    const group = Array.from({ length: 23 }, (_, i) => s.insert({ at: T0, id: `bact_${["Z", "a", "M", "_", "0"][i % 5]}${String(100 - i).padStart(3, "0")}` }))
    s.insert({ at: T0 + 1 })
    s.clock.freeze(T0 + 10 * SETTLE_MS)
    for (const limit of [1, 4, 5, 10, 22, 23, 24]) {
      const { ids } = await s.sync("start", limit)
      expectExactlyOnce(ids, s.db.foulad_business_activity.map((r) => r.id))
      expect(ids.filter((id) => group.some((g) => g.id === id))).toEqual(group.map((g) => g.id).sort())
    }
  })

  it("records inserted during paging are delivered once, on a later page or call", async () => {
    const s = setup()
    const first = Array.from({ length: 10 }, () => s.insert())
    let r = await run("memory.activity.list", s.ai, { cursor: "start", limit: 4 })
    const ids = r.activity.map((a: any) => a.id)
    const during = [s.insert(), s.insert(), s.insert()]
    while (r.has_more) {
      r = await run("memory.activity.list", s.ai, { cursor: r.next_cursor, limit: 4 })
      ids.push(...r.activity.map((a: any) => a.id))
      if (ids.length === 8) during.push(s.insert())
    }
    const rest = await s.sync(r.next_cursor)
    expectExactlyOnce([...ids, ...rest.ids], [...first, ...during].map((x) => x.id))
  })

  it("a late commit with an older database timestamp (inside the settle window) is not skipped", async () => {
    const s = setup()
    s.clock.freeze(T0)
    const a = s.insert({ at: T0 - 3000 })
    const b = s.insert({ at: T0 - 1000 })
    const one = await s.sync()
    expectExactlyOnce(one.ids, [a.id, b.id])
    // A transaction that started earlier commits now, stamped between a and b.
    const late = s.insert({ at: T0 - 2000 })
    const two = await s.sync(one.cursor)
    expect(two.ids).toEqual([late.id])
    s.clock.freeze(T0 + 2 * SETTLE_MS)
    expect((await s.sync(two.cursor)).ids).toEqual([])
  })

  it("keeps the newest-first listing without a cursor and still filters by entity type", async () => {
    const s = setup()
    s.insert(); const last = s.insert()
    const r = await run("memory.activity.list", s.ai, {})
    expect(r).toMatchObject({ order: "newest_first", count: 2 })
    expect(r.activity[0].id).toBe(last.id)
    expect((await run("memory.activity.list", s.ai, { cursor: "start", entity_type: "handoff" })).activity).toEqual([])
  })
})

describe("stable cursor: business brief deltas (memory.context)", () => {
  it.each([["database clock behind the app", -HOUR], ["database clock ahead of the app", HOUR]])("%s: deltas show each change once", async (_l, skew) => {
    const s = setup(skew)
    await run("memory.entries.write", s.ai, { title: "Audience", body: "Families" })
    const full = await run("memory.context", s.ai, { sections: ["memory", "changes"] })
    expect(full.memory.items.map((e: any) => e.title)).toEqual(["Audience"])
    expect(Math.abs(new Date(full.as_of).getTime() - (Date.now() + skew))).toBeLessThan(SETTLE_MS)
    const empty = await run("memory.context", s.ai, { cursor: full.cursor, sections: ["memory", "changes"] })
    expect(empty.memory.items).toEqual([])
    expect(empty.changes.items).toEqual([])
    await run("memory.entries.write", s.ai, { title: "Opening hours", body: "9 to 21" })
    const d1 = await run("memory.context", s.ai, { cursor: empty.cursor, sections: ["memory", "changes"] })
    expect(d1.memory.items.map((e: any) => e.title)).toEqual(["Opening hours"])
    expect(d1.changes.items).toHaveLength(1)
    const d2 = await run("memory.context", s.ai, { cursor: d1.cursor, sections: ["memory", "changes"] })
    expect(d2.memory.items).toEqual([])
    expect(d2.changes.items).toEqual([])
  })

  it("identical database timestamps: changes in the same millisecond as the cursor are still delivered once", async () => {
    const s = setup()
    s.clock.freeze(T0)
    await run("memory.entries.write", s.ai, { title: "A", body: "a" })
    const full = await run("memory.context", s.ai, { sections: ["memory"] })
    await run("memory.entries.write", s.ai, { title: "B", body: "b" })
    const d = await run("memory.context", s.ai, { cursor: full.cursor, sections: ["memory"] })
    expect(d.memory.items.map((e: any) => e.title)).toEqual(["B"])
    s.clock.freeze(T0 + 2 * SETTLE_MS)
    const d2 = await run("memory.context", s.ai, { cursor: d.cursor, sections: ["memory"] })
    expect(d2.memory.items).toEqual([])
  })
})

describe("stable cursor: pageAfter on its own", () => {
  it("fetches the whole boundary group when the database page cuts it", async () => {
    const rows = [1, 2, 2, 2, 2, 3].map((t, i) => ({ id: `r${5 - i}`, created_at: new Date(t) }))
    const list = jest.fn(async (f: any, o: any) => {
      let x = rows.filter((r) => (f.created_at instanceof Date ? +r.created_at === +f.created_at : !f.created_at || (f.created_at.$gte ? +r.created_at >= +f.created_at.$gte : +r.created_at > +f.created_at.$gt)))
      if (o.order) x = [...x].sort((a, b) => +a.created_at - +b.created_at)
      return x.slice(0, o.take)
    })
    const p1 = await pageAfter({ list, filter: {}, cursor: null, limit: 2, horizonMs: 100 })
    expect(p1.items.map((r) => r.id)).toEqual(["r5", "r1"])
    expect(list).toHaveBeenCalledTimes(2) // the page cut the t=2 group: the whole group was loaded
    const p2 = await pageAfter({ list, filter: {}, cursor: p1.cursor, limit: 2, horizonMs: 100 })
    const p3 = await pageAfter({ list, filter: {}, cursor: p2.cursor, limit: 2, horizonMs: 100 })
    expect([...p1.items, ...p2.items, ...p3.items].map((r) => r.id)).toEqual(["r5", "r1", "r2", "r3", "r4", "r0"])
    expect(p3.has_more).toBe(false)
  })
})
