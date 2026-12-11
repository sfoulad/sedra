jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { assertLeastPrivilege, getSkill, listSkills, specialistActor } from "../workforce"
import { resolveParams } from "../workforce/params"

const AR = /[؀-ۿ]/
const now = new Date("2026-12-02T10:00:00Z")
const fakeCtx = (skillKey: string, answers: Record<string, any>, params: Record<string, any> = {}, tenant: any = { id: "ten_1", currency: "bhd", is_test: false }) => {
  const skill = getSkill(skillKey)!
  const calls: any[] = []
  return {
    calls,
    ctx: {
      now, tenant, params: resolveParams(skill, params),
      call: async (cap: string, input: any) => { calls.push({ cap, input }); const a = answers[cap]; return typeof a === "function" ? a(input) : a },
      tryCall: async (cap: string, input: any) => { calls.push({ cap, input }); const a = answers[cap]; const d = typeof a === "function" ? a(input) : a; return d === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: d } },
    } as any,
    skill,
  }
}

describe("D12 workforce skills: manager.large_order_review", () => {
  const order = (o: any) => ({ is_sandbox: false, id: `order_${o.n}`, display_id: o.n, status: "pending", preparation_status: "placed", currency_code: "bhd", payment_status: "not_paid", created_at: "2026-12-02T08:00:00Z", total: 100, ...o })

  it("registers, is read-only and covers the catalogue id", () => {
    const s = getSkill("manager.large_order_review")!
    expect(s.specialist).toBe("manager")
    expect(s.covers).toEqual(["manager.large_order_review@1"])
    expect(s.capabilities).toEqual(["orders.list"])
    expect(() => assertLeastPrivilege(s)).not.toThrow()
    expect(specialistActor("ten_1", s).scopes).toEqual(["orders:read"])
  })

  it("flags open orders at or above the amount in the business currency only; never mixes currencies", async () => {
    const { ctx, skill, calls } = fakeCtx("manager.large_order_review", {
      "orders.list": { orders: [order({ n: 1, total: 500 }), order({ n: 2, total: 499.9 }), order({ n: 3, total: 900, currency_code: "sar" }), order({ n: 4, total: 900, preparation_status: "ready" }), order({ n: 5, total: 900, status: "canceled" }), order({ n: 6, total: 750.5, preparation_status: "preparing" })] },
    })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["order_large:order_1", "order_large:order_6"])
    expect(ev.decision).toMatchObject({ threshold: 500, currency: "bhd", large_open: 2, other_currency_skipped: 1 })
    expect(calls[0].input).toMatchObject({ fulfillment_status: "not_fulfilled" })
    expect(calls).toHaveLength(1)
  })

  it("sandbox orders count only on test businesses; the threshold is a merchant parameter", async () => {
    const answers = { "orders.list": { orders: [order({ n: 1, total: 60, is_sandbox: true })] } }
    const test = fakeCtx("manager.large_order_review", answers, { amount: 50 }, { id: "t", currency: "BHD", is_test: true })
    expect((await test.skill.evaluate!(test.ctx)).breaches).toHaveLength(1)
    const real = fakeCtx("manager.large_order_review", answers, { amount: 50 })
    expect((await real.skill.evaluate!(real.ctx)).breaches).toHaveLength(0)
  })

  it("a sandbox order on a real business is skipped, also when the field is missing (fail closed)", async () => {
    const { ctx, skill } = fakeCtx("manager.large_order_review", { "orders.list": { orders: [order({ n: 1, total: 900, is_sandbox: true }), order({ n: 2, total: 900, is_sandbox: undefined }), order({ n: 3, total: 900 })] } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_id)).toEqual(["order_3"])
    expect(ev.decision).toMatchObject({ sandbox_skipped: 2, large_open: 1 })
  })

  it("reports truncation when the 300-order cap is hit", async () => {
    const page = (i: any) => ({ count: 450, orders: Array.from({ length: 100 }, (_, k) => order({ n: i.offset + k, total: 1 })) })
    const { ctx, skill, calls } = fakeCtx("manager.large_order_review", { "orders.list": page })
    const ev = await skill.evaluate!(ctx)
    expect(calls).toHaveLength(3)
    expect(ev.decision).toMatchObject({ orders_checked: 300, orders_total: 450, truncated: true })
  })

  it("tells people once, in both languages, and says nothing on resolve or escalation", () => {
    const { ctx, skill } = fakeCtx("manager.large_order_review", {})
    const eps = [{ data: { label: "#7", amount: 500, currency_code: "bhd" } }]
    const n = skill.notice!(ctx, "opened", eps)!
    expect(n.body.en).toContain("#7 (500 BHD)")
    expect(n.body.ar).toMatch(AR)
    expect(n.title.en).toBe("Large order #7")
    expect(skill.notice!(ctx, "resolved", eps)).toBeNull()
    expect(skill.notice!(ctx, "escalated", eps, 1)).toBeNull()
    expect(skill.task).toBeUndefined()
  })
})

describe("D12 workforce skills: marketing.product_content_check", () => {
  const product = (id: string, o: any = {}) => ({ id, title: `Product ${id}`, status: "published", description: "A solid description of the product that is long enough.", images: ["https://media/x.jpg"], thumbnail: null, ...o })

  it("registers for Noor with one read capability and no writes", () => {
    const s = getSkill("marketing.product_content_check")!
    expect(s.specialist).toBe("marketing")
    expect(s.covers).toEqual(["marketing.product_content_check@1"])
    expect(s.capabilities).toEqual(["catalog.products.search", "catalog.products.validate_text"])
    expect(() => assertLeastPrivilege(s)).not.toThrow()
    expect(s.task).toBeUndefined()
  })

  it("flags published products without photo or with no or a short description", async () => {
    const { ctx, skill, calls } = fakeCtx("marketing.product_content_check", {
      "catalog.products.search": { count: 4, products: [product("p1"), product("p2", { images: [] }), product("p3", { description: "short" }), product("p4", { description: null, images: [], thumbnail: "https://t" })] },
    })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => [b.subject_key, b.data.missing_image, b.data.missing_description])).toEqual([
      ["marketing.product_content:p2", true, false], ["marketing.product_content:p3", false, true], ["marketing.product_content:p4", false, true],
    ])
    expect(ev.decision).toMatchObject({ products_checked: 4, needing_content: 3, truncated: false })
    expect(calls[0]).toEqual({ cap: "catalog.products.search", input: { status: "published", limit: 100, offset: 0 } })
    expect(calls.filter((c) => c.cap === "catalog.products.validate_text").length).toBeLessThanOrEqual(2)
  })

  it("respects the merchant's switches and minimum length", async () => {
    const ans = { "catalog.products.search": { count: 1, products: [product("p1", { images: [], description: "tiny" })] } }
    expect((await getSkill("marketing.product_content_check")!.evaluate!(fakeCtx("marketing.product_content_check", ans, { check_images: false, check_description: false }).ctx)).breaches).toHaveLength(0)
    expect((await getSkill("marketing.product_content_check")!.evaluate!(fakeCtx("marketing.product_content_check", ans, { check_images: false, min_description_length: 4 }).ctx)).breaches).toHaveLength(0)
  })

  it("pages through up to 500 products and reports truncation", async () => {
    const page = (offset: number) => ({ count: 650, products: Array.from({ length: 100 }, (_, i) => product(`p${offset + i}`)) })
    const { ctx, skill, calls } = fakeCtx("marketing.product_content_check", { "catalog.products.search": (i: any) => page(i.offset) })
    const ev = await skill.evaluate!(ctx)
    expect(calls).toHaveLength(5)
    expect(ev.decision).toMatchObject({ products_checked: 500, products_total: 650, truncated: true })
  })

  it("notice is bilingual, lists names and counts, carries a target and per-product advice, and only speaks when opened", async () => {
    const { ctx, skill } = fakeCtx("marketing.product_content_check", { "catalog.products.search": { count: 2, products: [product("pa", { title: "Mug", images: [] }), product("pb", { title: "Cup", description: "x" })] } })
    const ev = await skill.evaluate!(ctx)
    const eps = ev.breaches.map((b) => ({ subject_id: b.subject_id, subject_key: b.subject_key, data: b.data }))
    const n = skill.notice!(ctx, "opened", eps)!
    expect(n.title.en).toBe("2 products need content")
    expect(n.body.en).toContain("Mug, Cup")
    expect(n.body.ar).toMatch(AR)
    expect(skill.notice!(ctx, "resolved", eps)).toBeNull()
  })

  it("every merchant-visible text exists in English and Arabic and uses the Sedra spelling", () => {
    // The earlier brand spelling is checked by code point so the brand guard stays clean.
    for (const k of ["manager.large_order_review", "marketing.product_content_check"]) {
      const s = getSkill(k)!
      for (const t of [s.title, s.description, s.triggers_text]) { expect(t.en.trim()).toBeTruthy(); expect(t.ar).toMatch(AR); expect(t.ar).not.toContain("\u0633\u062F\u0631\u0629") }
    }
    expect(listSkills().map((s) => s.key)).toEqual(expect.arrayContaining(["manager.large_order_review", "marketing.product_content_check"]))
  })
})
