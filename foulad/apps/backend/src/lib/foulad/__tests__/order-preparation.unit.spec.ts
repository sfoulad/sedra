/** Order preparation states (D8b): pure state rules, the conditional write, vendor scoping and the capabilities. */
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

jest.mock("../scope", () => ({
  TenantScope: { salesChannelIds: async () => ["sc_1"] },
  assertScopedOrder: jest.fn(async () => undefined),
  vendorOrderShares: async () => null,
  vendorProductIds: async () => [],
  tenantCategoryIds: jest.fn(),
  scopedProductIds: jest.fn(),
  assertScopedProduct: jest.fn(),
}))

import { customerPreparation, effectivePreparation, nextStep, preparationEvents, preparationFilterSql, storedPreparation, transitionPreparation, checkTransition } from "../order-preparation"

/**
 * In-memory "order" row behind a fake PG connection that understands the statements Core sends: the preparation
 * read, the vendor share lookup, the conditional preparation UPDATE and setOrderMetadataKey's one-key UPDATE.
 * Each UPDATE applies atomically to the current row, like Postgres.
 */
const SHARES: Record<string, string> = { ven_a: "vord_a", ven_b: "vord_b" }
function fakeOrder(init: { status?: string; prep?: any; fulfilled?: boolean; vendorFulfilled?: boolean; metadata?: any } = {}) {
  const row: any = { id: "order_1", status: init.status ?? "pending", metadata: { ...(init.metadata ?? {}), ...(init.prep ? { sedra_preparation: init.prep } : {}) }, fulfilled: !!init.fulfilled, vendorFulfilled: !!init.vendorFulfilled }
  Object.defineProperty(row, "prep", { get: () => row.metadata.sedra_preparation ?? null, set: (v) => { row.metadata.sedra_preparation = v } })
  const sent: Array<{ sql: string; binds: any[] }> = []
  const events: any[] = []
  let loseNextRace: null | (() => void) = null
  const tick = () => new Promise((r) => setImmediate(r))
  const pg = {
    raw: async (sql: string, binds: any[] = []) => {
      sent.push({ sql, binds })
      await tick()
      if (/^\s*update "order" set metadata = jsonb_set\(.*array\[\?\]/s.test(sql)) {
        const [key, value, id] = binds
        if (id !== row.id) return { rows: [] }
        if (/->\?\) is null/.test(sql) && row.metadata[key] !== undefined) return { rows: [] }
        row.metadata = { ...row.metadata, [key]: JSON.parse(value) }
        return { rows: [{ id }] }
      }
      if (/^\s*update "order"/.test(sql)) {
        if (loseNextRace) { loseNextRace(); loseNextRace = null; return { rows: [] } }
        const share = /'vendors', /.test(sql) ? binds[0] : null
        const patch = JSON.parse(share ? binds[3] : binds[0])
        const expected = binds[binds.length - 1]
        const p = row.prep ?? {}
        const stored = share ? p.vendors?.[share]?.status ?? "placed" : p.status ?? "placed"
        if (row.status === "canceled" || stored !== expected) return { rows: [] }
        row.prep = share ? { ...p, vendors: { ...(p.vendors ?? {}), [share]: { ...(p.vendors?.[share] ?? {}), ...patch } } } : { ...p, ...patch }
        return { rows: [{ id: row.id }] }
      }
      if (/^select id from foulad_vendor_order/.test(sql)) return { rows: SHARES[binds[1]] ? [{ id: SHARES[binds[1]] }] : [] }
      if (/from "order" o where o.id = any/.test(sql)) {
        const vendor = binds.length === 3 ? binds[0] : null
        const p = row.prep
        const by_vendor = p?.vendors ? Object.fromEntries(Object.entries(SHARES).filter(([, k]) => p.vendors[k]).map(([v, k]) => [v, p.vendors[k]])) : null
        return { rows: [{ id: row.id, status: row.status, prep: vendor ? p?.vendors?.[SHARES[vendor]] ?? null : p, by_vendor, fulfilled: vendor ? row.vendorFulfilled : row.fulfilled, fulfilled_at: row.fulfilled ? new Date("2026-12-01T10:00:00Z") : null }] }
      }
      return { rows: [] }
    },
  }
  const container = { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? pg : k === Modules.EVENT_BUS ? { emit: async (e: any) => { events.push(e) } } : {}) }
  return { row, sent, events, container, loseRace: (fn: () => void) => { loseNextRace = fn } }
}
const actor = { type: "user", id: "user_1" }

describe("effective preparation status", () => {
  it("missing or unknown stored values read as placed", () => {
    expect(effectivePreparation({}, { canceled: false, fulfilled: false }).status).toBe("placed")
    expect(effectivePreparation({ status: "bogus" }, { canceled: false, fulfilled: false }).status).toBe("placed")
    expect(storedPreparation("not an object")).toEqual({})
  })
  it("canceled wins over everything; an active fulfilment implies ready with its time", () => {
    expect(effectivePreparation({ status: "preparing" }, { canceled: true, fulfilled: true }).status).toBe("canceled")
    const v = effectivePreparation({ status: "accepted", accepted_at: "2026-12-01T09:00:00Z" }, { canceled: false, fulfilled: true, fulfilled_at: "2026-12-01T10:00:00Z" })
    expect(v).toMatchObject({ status: "ready", implied_by_fulfillment: true, accepted_at: "2026-12-01T09:00:00.000Z", ready_at: "2026-12-01T10:00:00.000Z" })
    expect(effectivePreparation({ status: "ready", ready_at: "2026-12-01T09:30:00Z", ready_for: "pickup" }, { canceled: false, fulfilled: true }).implied_by_fulfillment).toBe(false)
  })
  it("next steps: placed > accepted > preparing > ready, nothing after ready or canceled", () => {
    expect([nextStep("placed"), nextStep("accepted"), nextStep("preparing"), nextStep("ready"), nextStep("canceled")]).toEqual(["accepted", "preparing", "ready", null, null])
  })
  it("vendor shares read only their own entry (keyed by the share id)", () => {
    const prep = { status: "ready", vendors: { vord_a: { status: "accepted" } } }
    expect(storedPreparation(prep, "vord_a").status).toBe("accepted")
    expect(storedPreparation(prep, "vord_b")).toEqual({})
    expect(storedPreparation(prep, null).status).toBe("ready")
  })
  it("customer view: status and times, never who acted", () => {
    const v = customerPreparation({ status: "pending", metadata: { sedra_preparation: { status: "accepted", accepted_at: "2026-12-01T09:00:00Z" } }, fulfillments: [] })
    expect(v).toEqual({ status: "accepted", ready_for: null, accepted_at: "2026-12-01T09:00:00.000Z", preparing_at: null, ready_at: null, implied_by_fulfillment: false })
    expect(customerPreparation({ status: "pending", metadata: {}, fulfillments: [{ canceled_at: "x" }] }).status).toBe("placed")
  })
  it("history events carry ready_for; the actor is filled from the audit log, never from metadata", () => {
    expect(preparationEvents({ accepted_at: "2026-12-01T09:00:00Z", ready_at: "2026-12-01T09:10:00Z", ready_for: "pickup" })).toEqual([
      { type: "accepted", at: "2026-12-01T09:00:00.000Z", actor: null },
      { type: "ready", at: "2026-12-01T09:10:00.000Z", actor: null, note: "pickup" },
    ])
  })
})

describe("list filter SQL", () => {
  it("ready includes fulfilled orders; earlier steps exclude them; vendor seats filter on their own entry", () => {
    expect(preparationFilterSql("ready").sql).toMatch(/order_fulfillment/)
    const placed = preparationFilterSql("placed")
    expect(placed.sql).toMatch(/not exists/)
    expect(placed.bindings).toEqual(["placed"])
    const vendor = preparationFilterSql("accepted", "ven_a")
    expect(vendor.sql).toMatch(/foulad_vendor_order/)
    expect(vendor.sql).toMatch(/'vendors'->\(select vs\.id from foulad_vendor_order/)
    expect(vendor.bindings).toEqual(["ven_a", "ven_a", "accepted"])
    expect(preparationFilterSql("canceled")).toEqual({ sql: "o.status = 'canceled'", bindings: [] })
  })
})

describe("transitions", () => {
  it("placed > accepted > preparing > ready with a timestamp per step, and one event each", async () => {
    const f = fakeOrder()
    const ctx = { container: f.container, tenantId: "ten_1", vendorId: null, actor }
    const a = await transitionPreparation(ctx, "order_1", "accepted")
    expect(a).toMatchObject({ order_id: "order_1", preparation_status: "accepted", already: false })
    await transitionPreparation(ctx, "order_1", "preparing")
    const r = await transitionPreparation(ctx, "order_1", "ready", "pickup")
    expect(r.preparation).toMatchObject({ status: "ready", ready_for: "pickup", implied_by_fulfillment: false })
    expect(r.preparation.accepted_at && r.preparation.preparing_at && r.preparation.ready_at).toBeTruthy()
    expect(f.row.prep).toMatchObject({ status: "ready", ready_for: "pickup" })
    expect(Object.keys(f.row.prep).sort()).toEqual(["accepted_at", "preparing_at", "ready_at", "ready_for", "status"])
    expect(f.events.map((e) => e.data.status)).toEqual(["accepted", "preparing", "ready"])
    expect(f.events[0]).toMatchObject({ name: "foulad.order.preparation_changed", data: { order_id: "order_1", tenant_id: "ten_1", vendor_id: null } })
  })
  it("the write is one conditional UPDATE that keeps other metadata keys", async () => {
    const f = fakeOrder()
    await transitionPreparation({ container: f.container, tenantId: "ten_1", vendorId: null, actor }, "order_1", "accepted")
    const upd = f.sent.find((x) => /^\s*update "order"/.test(x.sql))!
    expect(upd.sql).toMatch(/jsonb_set\(/)
    expect(upd.sql).toMatch(/o\.status <> 'canceled'/)
    expect(upd.sql).toMatch(/coalesce\(o\.metadata->'sedra_preparation'->>'status', 'placed'\) = \?/)
    expect(upd.binds.slice(-2)).toEqual(["order_1", "placed"])
  })
  it("repeating the current step is a no-op (already=true), with no write and no event", async () => {
    const f = fakeOrder({ prep: { status: "accepted", accepted_at: "2026-12-01T09:00:00Z" } })
    const r = await transitionPreparation({ container: f.container, tenantId: "ten_1", vendorId: null, actor }, "order_1", "accepted")
    expect(r.already).toBe(true)
    expect(f.sent.some((x) => /^\s*update/.test(x.sql))).toBe(false)
    expect(f.events).toEqual([])
  })
  it("skipping or going back is refused with invalid_transition, current_status and allowed_next", async () => {
    const f = fakeOrder()
    const ctx = { container: f.container, tenantId: "ten_1", vendorId: null, actor }
    await expect(transitionPreparation(ctx, "order_1", "ready")).rejects.toMatchObject({ code: "conflict", details: { reason: "invalid_transition", current_status: "placed", allowed_next: "accepted" } })
    f.row.prep = { status: "preparing" }
    await expect(transitionPreparation(ctx, "order_1", "accepted")).rejects.toMatchObject({ details: { reason: "invalid_transition", current_status: "preparing", allowed_next: "ready" } })
  })
  it("canceled orders are refused with order_canceled", async () => {
    const f = fakeOrder({ status: "canceled", prep: { status: "accepted" } })
    await expect(checkTransition({ container: f.container, tenantId: "ten_1", vendorId: null, actor }, "order_1", "preparing")).rejects.toMatchObject({ code: "conflict", details: { reason: "order_canceled" } })
  })
  it("a fulfilled order already reads as ready: ready is a no-op, earlier steps are refused", async () => {
    const f = fakeOrder({ fulfilled: true })
    const ctx = { container: f.container, tenantId: "ten_1", vendorId: null, actor }
    expect((await transitionPreparation(ctx, "order_1", "ready", "dispatch")).already).toBe(true)
    await expect(transitionPreparation(ctx, "order_1", "accepted")).rejects.toMatchObject({ details: { reason: "invalid_transition", current_status: "ready", allowed_next: null } })
  })
  it("losing a race to a cancel returns 409 order_canceled; losing it to the same step is already=true", async () => {
    const f = fakeOrder()
    const ctx = { container: f.container, tenantId: "ten_1", vendorId: null, actor }
    f.loseRace(() => { f.row.status = "canceled" })
    await expect(transitionPreparation(ctx, "order_1", "accepted")).rejects.toMatchObject({ details: { reason: "order_canceled" } })
    const g = fakeOrder()
    g.loseRace(() => { g.row.prep = { status: "accepted" } })
    expect((await transitionPreparation({ ...ctx, container: g.container }, "order_1", "accepted")).already).toBe(true)
  })
  it("vendor seats move only their own entry, keyed by the share id; the order-level step and other vendors are untouched", async () => {
    const f = fakeOrder({ prep: { status: "placed", vendors: { vord_b: { status: "preparing" } } } })
    const r = await transitionPreparation({ container: f.container, tenantId: "ten_1", vendorId: "ven_a", actor }, "order_1", "accepted")
    expect(r).toMatchObject({ preparation_status: "accepted", vendor_id: "ven_a" })
    expect(f.row.prep.status).toBe("placed")
    expect(f.row.prep.vendors).toEqual({ vord_a: { status: "accepted", accepted_at: expect.any(String) }, vord_b: { status: "preparing" } })
    // The business sees each vendor's step by vendor id (mapped back server-side).
    const { preparationOf } = require("../order-preparation")
    const biz = (await preparationOf({ container: f.container, vendorId: null }, ["order_1"])).get("order_1")
    expect(biz.vendors.map((v: any) => [v.vendor_id, v.status]).sort()).toEqual([["ven_a", "accepted"], ["ven_b", "preparing"]])
    // A seat with no share in this order is refused before any write.
    await expect(transitionPreparation({ container: f.container, tenantId: "ten_1", vendorId: "ven_x", actor }, "order_1", "accepted")).rejects.toMatchObject({ code: "not_found" })
    // The vendor's view is its own share: its fulfilled share implies ready.
    const g = fakeOrder({ vendorFulfilled: true })
    expect((await checkTransition({ container: g.container, tenantId: "ten_1", vendorId: "ven_a", actor }, "order_1", "ready")).already).toBe(true)
  })
  it("the order must belong to the caller's business (and vendor) before anything is read or written", async () => {
    const scope = require("../scope")
    scope.assertScopedOrder.mockImplementationOnce(async () => { throw Object.assign(new Error("Order order_x not found in this business"), { code: "not_found" }) })
    const f = fakeOrder()
    await expect(transitionPreparation({ container: f.container, tenantId: "ten_1", vendorId: null, actor }, "order_x", "accepted")).rejects.toMatchObject({ code: "not_found" })
    expect(f.sent).toEqual([])
  })
})

describe("shopper-visible metadata holds no identities", () => {
  it("after every step (business and vendor seats), metadata has no user, api_client or vendor ids", async () => {
    const f = fakeOrder()
    for (const a of [{ type: "user", id: "user_staff_1" }, { type: "api_client", id: "apic_9" }]) {
      const ctx = { container: f.container, tenantId: "ten_1", vendorId: null, actor: a }
      if (a.type === "user") { await transitionPreparation(ctx, "order_1", "accepted"); await transitionPreparation(ctx, "order_1", "preparing") }
      else await transitionPreparation(ctx, "order_1", "ready", "dispatch")
    }
    await transitionPreparation({ container: f.container, tenantId: "ten_1", vendorId: "ven_a", actor: { type: "user", id: "user_vendor_7" } }, "order_1", "accepted")
    const json = JSON.stringify(f.row.metadata)
    for (const id of ["user_staff_1", "apic_9", "api_client", "user:", "user_vendor_7", "ven_a", "_by"]) expect(json).not.toContain(id)
    expect(f.row.metadata.sedra_preparation.vendors).toHaveProperty("vord_a")
  })
})

describe("order metadata writers set only their own key (B1)", () => {
  const { setOrderMetadataKey } = require("../order-metadata")
  it("a note write racing an accept: both survive", async () => {
    for (let i = 0; i < 20; i++) {
      const f = fakeOrder({ metadata: { keep_me: "yes" } })
      const ctx = { container: f.container, tenantId: "ten_1", vendorId: null, actor }
      const { listCapabilities } = require("../capabilities")
      const note = listCapabilities().find((c: any) => c.name === "orders.note.update")
      await Promise.all(i % 2 ? [note.handler(ctx, { order_id: "order_1", note: `ring ${i}` }), transitionPreparation(ctx, "order_1", "accepted")] : [transitionPreparation(ctx, "order_1", "accepted"), note.handler(ctx, { order_id: "order_1", note: `ring ${i}` })])
      expect(f.row.metadata).toMatchObject({ keep_me: "yes", note: `ring ${i}`, sedra_preparation: { status: "accepted" } })
    }
  })
  it("the helper is one jsonb_set UPDATE on one key; onlyIfAbsent never overwrites; bad keys are refused", async () => {
    const f = fakeOrder({ metadata: { sedra_delivery: { v: 1 } } })
    expect(await setOrderMetadataKey(f.container, "order_1", "cancel_reason", "out of stock")).toBe(true)
    expect(await setOrderMetadataKey(f.container, "order_1", "sedra_delivery", { v: 2 }, { onlyIfAbsent: true })).toBe(false)
    expect(f.row.metadata).toEqual({ sedra_delivery: { v: 1 }, cancel_reason: "out of stock" })
    expect(f.sent.every((x) => /^\s*update "order" set metadata = jsonb_set\(/.test(x.sql))).toBe(true)
    await expect(setOrderMetadataKey(f.container, "order_1", "a.b'; drop", 1)).rejects.toThrow(/Invalid order metadata key/)
  })
  it("cancel, note, delivery snapshot and building contribution no longer write the whole metadata", () => {
    const fs = require("fs"), path = require("path")
    const src = (p: string) => fs.readFileSync(path.join(__dirname, "..", p), "utf8")
    for (const [file, key] of [["capabilities/orders-manage.ts", "cancel_reason"], ["capabilities/merchant-ops.ts", "note"], ["address/delivery.ts", "sedra_delivery"], ["address/delivery.ts", "sedra_building_contribution"]]) {
      expect(src(file)).toContain(`setOrderMetadataKey(`)
      expect(src(file)).toContain(`"${key}"`)
      expect(src(file)).not.toMatch(/metadata: \{ \.\.\.\(\(?(o|data\[0\] as any)\)?\??\.?metadata/)
    }
  })
})

describe("capabilities", () => {
  const { listCapabilities } = require("../capabilities")
  const caps = new Map<string, any>(listCapabilities().map((c: any) => [c.name, c]))
  it("orders.accept / prepare / ready: writes like fulfilment (operator, orders:write), vendor-aware, no approval", () => {
    const ful = caps.get("orders.fulfillment.create")
    for (const n of ["orders.accept", "orders.prepare", "orders.ready"]) {
      const c = caps.get(n)
      expect(c).toBeTruthy()
      expect({ action: c.action, scope: c.scope, minRole: c.minRole, tenantScoped: c.tenantScoped, vendorAware: c.vendorAware }).toEqual({ action: "write", scope: ful.scope, minRole: ful.minRole, tenantScoped: true, vendorAware: true })
      expect(c.humanApproval || c.humanOnly || c.action === "sensitive").toBeFalsy()
      expect(typeof c.preview).toBe("function")
      expect(c.input.safeParse({ order_id: "order_1", extra: 1 }).success).toBe(false)
    }
    expect(caps.get("orders.ready").input.safeParse({ order_id: "order_1", ready_for: "pickup" }).success).toBe(true)
    expect(caps.get("orders.ready").input.safeParse({ order_id: "order_1", ready_for: "drone" }).success).toBe(false)
    expect(caps.get("orders.accept").input.safeParse({ order_id: "order_1", ready_for: "pickup" }).success).toBe(false)
  })
  it("orders.list accepts the preparation_status filter (additive, optional)", () => {
    const l = caps.get("orders.list")
    expect(l.input.safeParse({}).success).toBe(true)
    expect(l.input.safeParse({ preparation_status: "preparing" }).success).toBe(true)
    expect(l.input.safeParse({ preparation_status: "cooking" }).success).toBe(false)
  })
  it("cancel stays a person-approved proposal for AI (reject at accept = orders.cancel with a reason)", () => {
    expect(caps.get("orders.cancel").humanApproval).toBe(true)
  })
})
