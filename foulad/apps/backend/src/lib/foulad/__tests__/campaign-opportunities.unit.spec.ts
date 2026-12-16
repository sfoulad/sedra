jest.mock("../scope", () => ({ TenantScope: { assertProduct: jest.fn() }, tenantCategoryIds: jest.fn(async () => []), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { buildProposal, eligibleOccurrences, overlayFor, packFor, pickProducts, priorityOf, stockOf, templateOverlay, type ProductStock } from "../campaign-opportunities"
import { Overlay, LIMITS } from "../campaigns"
import { getCapability, listCapabilities } from "../capabilities"
import { actionRefOf, prominenceOf, targetOf } from "../notification-meta"
import { CAPABILITY_EXEMPT, ROUTE_COVERAGE } from "../mcp-coverage"
import { runCampaignOpportunities } from "../../../jobs/campaign-opportunities"

const item = (o: Partial<any> = {}): any => ({
  occurrence_id: "calocc_bh", event_key: "bh_national_day", source: "dataset", kind: "national_day", name: { en: "Bahrain National Day", ar: "العيد الوطني البحريني" },
  country: "BH", starts_on: "2026-12-16", ends_on: "2026-12-17", timezone: "Asia/Bahrain", starts_at: "2026-12-15T21:00:00.000Z", ends_at: "2026-12-17T21:00:00.000Z",
  status: "confirmed", confidence: "fixed", tier: 1, lead_days: 21, days_until: 15, in_lead_window: true, suggested_packs: ["bh-national-day@1"], ...o,
})
const st = (id: string, availability: ProductStock["availability"], created = "2026-01-01T00:00:00.000Z", qty: number | null = availability === "in_stock" ? 5 : availability === "untracked" ? null : 0): ProductStock =>
  ({ product_id: id, title: id.toUpperCase(), created_at: created, availability, available_quantity: qty })

describe("stock per product (D6)", () => {
  it("in stock from available units at the business's locations; untracked when a variant does not track stock; drafts left out", () => {
    const s = stockOf([
      { id: "p1", title: "One", status: "published", variants: [{ id: "v1", manage_inventory: true }] },
      { id: "p2", title: "Two", status: "published", variants: [{ id: "v2", manage_inventory: true }] },
      { id: "p3", title: "Three", status: "published", variants: [{ id: "v3", manage_inventory: false }] },
      { id: "p4", title: "Four", status: "draft", variants: [{ id: "v4", manage_inventory: true }] },
      { id: "p5", title: "Five", status: "published", variants: [] },
    ], [
      { product_id: "p1", variant_id: "v1", available_quantity: 3 }, { product_id: "p1", variant_id: "v1", available_quantity: 2 },
      { product_id: "p2", variant_id: "v2", available_quantity: 0 }, { product_id: "p4", variant_id: "v4", available_quantity: 9 },
    ])
    expect(s.map((x) => [x.product_id, x.availability, x.available_quantity])).toEqual([["p1", "in_stock", 5], ["p2", "out_of_stock", 0], ["p3", "untracked", null], ["p5", "out_of_stock", 0]])
  })
})

describe("product picks (D6)", () => {
  const stock = [st("a", "in_stock", "2026-01-01"), st("b", "out_of_stock"), st("c", "untracked", "2026-03-01"), st("d", "in_stock", "2026-02-01"), st("e", "in_stock", "2026-04-01")]
  it("best sellers first, then last year's sellers, then the newest; never an out-of-stock product", () => {
    const r = pickProducts(stock, [{ product_id: "b", units: 50 }, { product_id: "d", units: 9 }, { product_id: "a", units: 3 }], [{ product_id: "c", units: 2 }])
    expect(r.picked.map((p) => p.product_id)).toEqual(["d", "a", "c", "e"])
    expect(r.picked.some((p) => p.product_id === "b")).toBe(false)
    expect(r.top_sellers_out_of_stock).toBe(1)
    expect(r.picked.find((p) => p.product_id === "c")).toMatchObject({ availability: "untracked", reasons: ["sold_last_year_event", "stock_not_tracked"], evidence: ["inventory", "sales_last_year"] })
    expect(r.picked.find((p) => p.product_id === "e")!.reasons).toEqual(["newest_available", "in_stock"])
  })
  it("at most 8, and nothing when nothing is available", () => {
    const many = Array.from({ length: 20 }, (_, i) => st(`p${i}`, "in_stock"))
    expect(pickProducts(many, [], null).picked).toHaveLength(LIMITS.featured_max_products)
    expect(pickProducts([st("x", "out_of_stock")], [{ product_id: "x", units: 4 }], null).picked).toEqual([])
  })
})

describe("priority and eligibility (D6)", () => {
  it("priority from tier, days left and readiness", () => {
    expect(priorityOf(1, 15, true).priority).toBe("medium")
    expect(priorityOf(1, 10, true).priority).toBe("high")
    expect(priorityOf(3, 20, true).priority).toBe("low")
    expect(priorityOf(3, 20, false).priority).toBe("medium")
    expect(priorityOf(2, 5, true)).toEqual({ priority: "high", score: 4 })
  })
  it("inside the lead days, at least a day ahead, not cancelled, own country by default, one per event", () => {
    const items = [
      item(), item({ occurrence_id: "calocc_qa", event_key: "qa_national_day", country: "QA", starts_on: "2026-12-18" }),
      item({ occurrence_id: "calocc_ny_bh", event_key: "new_year", country: "BH", starts_on: "2026-12-31" }), item({ occurrence_id: "calocc_ny_sa", event_key: "new_year", country: "SA", starts_on: "2026-12-31" }),
      item({ occurrence_id: "calocc_far", event_key: "ramadan", in_lead_window: false }), item({ occurrence_id: "calocc_today", event_key: "x", days_until: 0 }),
      item({ occurrence_id: "calocc_cx", event_key: "y", status: "cancelled" }), item({ occurrence_id: null, event_key: "business_anniversary" }),
    ]
    const def = eligibleOccurrences(items, { countries: ["BH", "SA", "AE", "KW", "QA", "OM"], home_country: "BH", is_default: true })
    expect(def.map((i) => i.occurrence_id).sort()).toEqual(["calocc_bh", "calocc_ny_bh"])
    const chosen = eligibleOccurrences(items, { countries: ["SA", "QA"], home_country: "BH", is_default: false })
    expect(chosen.map((i) => i.occurrence_id).sort()).toEqual(["calocc_ny_sa", "calocc_qa"])
  })
})

describe("copy and overlay (D6)", () => {
  it("the calendar's pack, else a curated bilingual template; both valid overlays with at most 8 products", () => {
    expect(packFor(item())?.id).toBe("bh-national-day")
    expect(packFor(item({ suggested_packs: [] }))).toBeNull()
    const t = templateOverlay({ en: "Qatar National Day", ar: "اليوم الوطني القطري" })
    expect(t.announcement.en).toBe("Qatar National Day: our picks for you")
    expect(Overlay.safeParse(overlayFor(null, { en: "Qatar National Day", ar: "اليوم الوطني القطري" }, ["p1"])).success).toBe(true)
    const o = overlayFor(packFor(item()), item().name, Array.from({ length: 12 }, (_, i) => `p${i}`))
    expect(o.featured).toMatchObject({ source: "merchant_pick" })
    expect(o.featured!.product_ids).toHaveLength(8)
    expect(overlayFor(null, item().name, []).featured).toBeNull()
  })
})

describe("proposal (D6)", () => {
  const base = {
    item: item(), stock: [st("a", "in_stock"), st("b", "out_of_stock"), st("c", "untracked")],
    top90: { from: "2026-09-02", to: "2026-12-01", environment: "production", orders_considered: 4, products: [{ product_id: "b", units: 7 }, { product_id: "a", units: 2 }] },
    lastYear: null, maxDiscountPct: null, activePromotions: null, website: { published: true, theme_id: "retail" }, asOf: "2026-12-01T08:00:00.000Z",
  }
  it("every line, product, offer, theme and priority cites evidence that exists", () => {
    const { evidence, proposal } = buildProposal(base)
    const ids = new Set(evidence.map((e: any) => e.id))
    expect(proposal.lines.map((l) => l.key)).toEqual(["inventory", "sales", "finance", "manager", "marketing"])
    for (const l of proposal.lines) { expect(l.evidence.length).toBeGreaterThan(0); for (const e of l.evidence) expect(ids.has(e)).toBe(true); expect(l.text.en && l.text.ar).toBeTruthy() }
    for (const p of proposal.products) for (const e of p.evidence) expect(ids.has(e)).toBe(true)
    for (const e of [...proposal.theme.evidence, ...proposal.priority.evidence]) expect(ids.has(e)).toBe(true)
    for (const e of evidence) expect(e.source).toBeTruthy()
  })
  it("never proposes an out-of-stock product, and reports it as left out", () => {
    const { proposal } = buildProposal(base)
    expect(proposal.products.map((p) => p.product_id)).toEqual(["a", "c"])
    expect(proposal.overlay.featured!.product_ids).toEqual(["a", "c"])
    expect(proposal.lines[0].text.en).toContain("1 best seller is out of stock")
  })
  it("no offer without a maximum discount; with one, only up to it, margin unknown, nothing created", () => {
    expect(buildProposal(base).proposal.offer).toBeNull()
    expect(buildProposal({ ...base, maxDiscountPct: 0 }).proposal.offer).toBeNull()
    const r = buildProposal({ ...base, maxDiscountPct: 15, activePromotions: 2 })
    expect(r.proposal.offer).toEqual({ type: "percentage", up_to_pct: 15, margin: "unknown", created: false, evidence: ["preferences", "promotions"] })
    expect(r.evidence.find((e: any) => e.id === "promotions").data).toEqual({ active: 2 })
  })
  it("cites last year's event only when there were orders; the copy is the pack's, in English and Arabic", () => {
    const none = buildProposal({ ...base, lastYear: { from: "2025-12-15", to: "2025-12-17", environment: "production", orders_considered: 0, products: [] } })
    expect(none.evidence.some((e: any) => e.id === "sales_last_year")).toBe(false)
    const ly = buildProposal({ ...base, lastYear: { from: "2025-12-15", to: "2025-12-17", environment: "production", orders_considered: 3, products: [{ product_id: "c", units: 2 }] } })
    expect(ly.proposal.lines[1].evidence).toEqual(["sales_90d", "sales_last_year"])
    expect(ly.proposal.overlay.announcement).toEqual({ ar: "نحتفل معكم بالعيد الوطني البحريني", en: "Celebrating Bahrain National Day with you" })
    expect(ly.proposal.pack).toEqual({ id: "bh-national-day", version: 1 })
    expect(ly.proposal.theme).toMatchObject({ current_theme_id: "retail", keep_design: true, accent: "#CE1126", on_accent: "#FFFFFF" })
  })
  it("states no numbers it did not read (no forecasts, margins or invented statistics)", () => {
    const text = JSON.stringify(buildProposal(base).proposal.lines)
    expect(text).not.toMatch(/forecast|expected|increase|uplift|guarantee|%/i)
  })
})

describe("notifications, capabilities and the job (D6)", () => {
  it("campaign_opportunity: opens the opportunity, requires action until decided; the reminder for a converted campaign asks to schedule it", () => {
    const open = { type: "campaign_opportunity", opportunity_id: "campopp_1", tenant_id: "t", status: "open", specialist: "marketing" }
    expect(targetOf(open)).toEqual({ kind: "campaign_opportunity", id: "campopp_1" })
    expect(actionRefOf(open)).toBe("campaign_opportunity:campopp_1")
    expect(prominenceOf(open)).toEqual({ severity: "info", requires_action: true })
    expect(prominenceOf({ ...open, status: "reminder" }).severity).toBe("warning")
    expect(actionRefOf({ ...open, status: "reminder", campaign_id: "camp_9" })).toBe("campaign_schedule:camp_9")
  })
  it("capabilities: members read, managers convert, only people dismiss (documented MCP exemption); all behind SEDRA_CAMPAIGNS", () => {
    const list = getCapability("campaigns.opportunities.list")!, get = getCapability("campaigns.opportunities.get")!
    const convert = getCapability("campaigns.opportunities.convert")!, dismiss = getCapability("campaigns.opportunities.dismiss")!
    expect([list.minRole, get.minRole, convert.minRole, dismiss.minRole]).toEqual(["viewer", "viewer", "manager", "manager"])
    expect([list, get, convert, dismiss].every((c) => c.feature === "campaigns" && c.tenantScoped)).toBe(true)
    expect(convert.humanOnly).toBeFalsy()
    expect(convert.apiClientApproval).toBeUndefined()
    expect(dismiss.humanOnly).toBe(true)
    expect(dismiss.mcpExempt || CAPABILITY_EXEMPT["campaigns.opportunities.dismiss"]).toBeTruthy()
    for (const r of ["GET campaigns/opportunities", "GET campaigns/opportunities/[id]", "POST campaigns/opportunities/[id]/convert", "POST campaigns/opportunities/[id]/dismiss"]) expect(ROUTE_COVERAGE[r]).toBeTruthy()
    expect(listCapabilities().filter((c) => c.name.startsWith("campaigns.opportunities.")).length).toBe(4)
  })
  it("the job does nothing at all with the kill switch set", async () => {
    const container = { resolve: () => { throw new Error("must not be called") } }
    await expect(runCampaignOpportunities(container, { SEDRA_DISABLE_CAMPAIGNS: "1" })).resolves.toEqual({ skipped: "campaigns_disabled" })
    await expect(runCampaignOpportunities(container, { SEDRA_DISABLE_CAMPAIGNS: "yes" })).resolves.toEqual({ skipped: "campaigns_disabled" })
  })
})
