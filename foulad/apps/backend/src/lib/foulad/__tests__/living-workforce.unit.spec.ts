jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { ENGINE, assertLeastPrivilege, backoffMs, dueLevel, getSkill, listSkills, nextSlot, specialistActor, workforceEnabled } from "../workforce"
import { checkParam, paramsSchema, resolveParams } from "../workforce/params"
import { fill, listOf } from "../workforce/text"
import { getCapability } from "../registry"
import { SPECIALIST_KEYS } from "../specialist-identity"

const WAVE1 = ["inventory.stock_watch", "sales.preparation_watch", "finance.unpaid_followup", "manager.approvals_watch", "manager.daily_briefing"]
const AR = /[؀-ۿ]/

describe("Living Workforce skills (registry)", () => {
  it("registers the five wave-1 skills, each owned by one role key", () => {
    for (const k of WAVE1) expect(getSkill(k)).toBeTruthy()
    expect(listSkills().map((s) => s.specialist).every((s) => (SPECIALIST_KEYS as string[]).includes(s))).toBe(true)
    expect(Object.fromEntries(WAVE1.map((k) => [k, getSkill(k)!.specialist]))).toEqual({
      "inventory.stock_watch": "inventory", "sales.preparation_watch": "sales", "finance.unpaid_followup": "finance", "manager.approvals_watch": "manager", "manager.daily_briefing": "manager",
    })
  })

  it("each skill records the catalogue skill ids it covers (id@version)", () => {
    for (const s of listSkills()) {
      expect(s.covers.length).toBeGreaterThan(0)
      for (const id of s.covers) expect(id).toMatch(/^[a-z]+\.[a-z_]+@\d+$/)
    }
    expect(getSkill("manager.approvals_watch")!.covers).toEqual(expect.arrayContaining(["manager.approval_expiry_watch@1", "manager.approval_backlog@1"]))
    expect(getSkill("manager.daily_briefing")!.covers).toContain("manager.daily_briefing@1")
    expect(getSkill("inventory.stock_watch")!.covers).toEqual(["inventory.low_stock_watch@1", "inventory.stockout_alert@1"])
    expect(getSkill("sales.preparation_watch")!.covers).toContain("sales.preparation_deadline@1")
    expect(getSkill("finance.unpaid_followup")!.covers).toContain("finance.unpaid_followup@1")
  })

  it("every merchant-visible text exists in English and Arabic", () => {
    for (const s of listSkills()) {
      for (const t of [s.title, s.description, s.triggers_text]) { expect(t.en.trim()).toBeTruthy(); expect(t.ar).toMatch(AR) }
      for (const p of paramsSchema(s)) {
        expect(p.label.ar).toMatch(AR); expect(p.help.ar).toMatch(AR)
        if (p.type === "enum") for (const o of p.options) expect(o.label.ar).toMatch(AR)
      }
    }
  })

  it("least privilege: only existing, tenant-scoped, non-sensitive, non-people-only capabilities; actor scopes derive from them", () => {
    for (const s of listSkills()) expect(() => assertLeastPrivilege(s)).not.toThrow()
    const base = getSkill("inventory.stock_watch")!
    for (const bad of ["orders.refund", "payments.record", "website.publish", "office.assignments.create", "nope.nothing"]) {
      if (bad !== "nope.nothing" && !getCapability(bad)) continue
      expect(() => assertLeastPrivilege({ ...base, key: "x", capabilities: [bad] })).toThrow()
    }
    const a = specialistActor("ten_1", base)
    expect(a).toEqual({ type: "system", id: "sedra_workforce:ten_1:inventory", name: "Sedra workforce: Operations & Inventory", scopes: ["reports:read", "memory:write"], platformAdmin: false, memberships: { ten_1: "operator" } })
  })

  it("no skill declares a capability outside what it needs (wave 1 reads + task creation only)", () => {
    const writes = listSkills().filter((s) => WAVE1.includes(s.key)).flatMap((s) => s.capabilities.filter((c) => getCapability(c)!.action !== "read"))
    expect([...new Set(writes)]).toEqual(["memory.assignments.save"])
  })
})

describe("parameters", () => {
  const s = getSkill("inventory.stock_watch")!
  it("defaults, stored values and validated input", () => {
    expect(resolveParams(s, null)).toEqual({ low_stock_threshold: 5, alert_low_stock: true, escalate_after_hours: 24 })
    expect(resolveParams(s, { low_stock_threshold: 9, junk: 1 })).toMatchObject({ low_stock_threshold: 9 })
    expect(resolveParams(s, { low_stock_threshold: "bad" })).toMatchObject({ low_stock_threshold: 5 }) // stored junk falls back
    expect(() => resolveParams(s, null, { low_stock_threshold: -1 })).toThrow(/between/)
    expect(() => resolveParams(s, null, { unknown: 1 })).toThrow(/Unknown parameter/)
    expect(() => checkParam("t", { type: "time_of_day", default: "08:00", label: { en: "", ar: "" }, help: { en: "", ar: "" } }, "25:00")).toThrow()
    expect(() => resolveParams(getSkill("finance.unpaid_followup")!, null, { payment_methods: "card" })).toThrow(/one of/)
  })
})

describe("schedules, deadlines, escalation and retries", () => {
  it("daily slot in business time (Asia/Bahrain, UTC+3)", () => {
    const b = getSkill("manager.daily_briefing")!
    expect(nextSlot(b, { time_of_day: "08:00" }, "Asia/Bahrain", new Date("2026-12-01T04:00:00Z")).toISOString()).toBe("2026-12-01T05:00:00.000Z")
    expect(nextSlot(b, { time_of_day: "08:00" }, "Asia/Bahrain", new Date("2026-12-01T05:00:00Z")).toISOString()).toBe("2026-12-02T05:00:00.000Z")
    expect(nextSlot(getSkill("manager.approvals_watch")!, {}, "Asia/Bahrain", new Date("2026-12-01T05:00:00Z")).toISOString()).toBe("2026-12-01T05:15:00.000Z")
  })
  it("escalation level = highest level whose time has come", () => {
    const now = new Date("2026-12-01T10:00:00Z")
    const b: any = { escalations: [{ level: 1, at: new Date("2026-12-01T09:00:00Z"), to: "owners" }, { level: 2, at: new Date("2026-12-01T11:00:00Z"), to: "owners" }] }
    expect(dueLevel(b, now)).toBe(1)
    expect(dueLevel(b, new Date("2026-12-01T12:00:00Z"))).toBe(2)
    expect(dueLevel({ ...b, escalations: [] }, now)).toBe(0)
  })
  it("backoff 1, 5, 15 minutes; 3 attempts", () => {
    expect([1, 2, 3, 4].map(backoffMs)).toEqual([60_000, 300_000, 900_000, 900_000])
    expect(ENGINE.MAX_ATTEMPTS).toBe(3)
  })
  it("release switch: on by default, off with the kill switch (old enable variable ignored)", () => {
    expect(workforceEnabled({})).toBe(true)
    expect(workforceEnabled({ SEDRA_DISABLE_LIVING_WORKFORCE: "true" })).toBe(false)
    expect(workforceEnabled({ SEDRA_DISABLE_LIVING_WORKFORCE: "off" })).toBe(true)
  })
})

describe("bilingual text", () => {
  it("fills both languages with language-specific lists", () => {
    const names = listOf(["A", "B", "C", "D", "E"], 3)
    expect(names).toEqual({ en: "A, B, C and 2 more", ar: "A، B، C و2 غيرها" })
    expect(fill({ en: "Low: {n}", ar: "منخفض: {n}" }, { n: names })).toEqual({ en: "Low: A, B, C and 2 more", ar: "منخفض: A، B، C و2 غيرها" })
  })
  it("monitor notices are bilingual and never empty", () => {
    const ctx: any = { params: resolveParams(getSkill("inventory.stock_watch")!, null), now: new Date(), tenant: { id: "t" } }
    const eps = [{ id: "e1", subject_id: "v1", subject_key: "stock_out:v1:l", data: { label: "Lamp", condition: "out_of_stock" } }]
    const n = getSkill("inventory.stock_watch")!.notice!(ctx, "opened", eps)!
    expect(n.title).toEqual({ en: "An item ran out of stock", ar: "نفد مخزون منتج" })
    expect(n.body.ar).toContain("Lamp")
    for (const k of ["sales.preparation_watch", "finance.unpaid_followup", "manager.approvals_watch"]) {
      const s = getSkill(k)!
      const c: any = { params: resolveParams(s, null), now: new Date(), tenant: { id: "t" } }
      const e = [{ id: "e", subject_id: "x", data: { label: "#1", amount: "4.500", currency_code: "bhd", label_ar: "استرداد" } }]
      for (const kind of ["opened", "escalated"] as const) {
        const m = s.notice!(c, kind, e, 1)!
        expect(m.title.en).toBeTruthy(); expect(m.title.ar).toMatch(AR); expect(m.body.ar).toMatch(AR)
      }
    }
  })
})
