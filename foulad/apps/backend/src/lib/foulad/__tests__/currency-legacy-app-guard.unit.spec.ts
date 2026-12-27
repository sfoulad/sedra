/**
 * POST /sedra/app/invoke/:capability, the older-build currency layer (temporary): it must reshape a read that already
 * succeeded and never turn it into an error of its own (except the deliberate app_update_required), it must follow the
 * opt-in header exactly, and the agent route (MCP gateway) must stay grouped without any header.
 */
const mockState: { data: any; resolveTenant: jest.Mock } = { data: null, resolveTenant: jest.fn() }
jest.mock("../capabilities", () => ({}))
jest.mock("../app-auth", () => ({ appActor: async () => ({ actor: {}, sessionId: "s" }) }))
jest.mock("../actor", () => ({ actorFromApiKey: async () => ({}) }))
jest.mock("../authz", () => ({ withRequestContext: (a: any) => a }))
jest.mock("../act-as", () => ({ applyActAs: async (_s: any, a: any) => a }))
jest.mock("../registry", () => ({ getCapability: () => ({}) }))
jest.mock("../pipeline", () => ({
  invoke: async () => ({ ok: true, status: "success", capability: "x", tenant_id: null, data: mockState.data, meta: { request_id: "r" } }),
  resolveTenant: (...a: any[]) => mockState.resolveTenant(...a),
}))

import { POST as appPost } from "../../../api/foulad/app/invoke/[capability]/route"
import { POST as sedraAppPost } from "../../../api/sedra/app/invoke/[capability]/route"
import { POST as foulad_agent } from "../../../api/foulad/agent/invoke/[capability]/route"
import { POST as sedra_agent } from "../../../api/sedra/agent/invoke/[capability]/route"
import { compareRow, payoutLines, summariseSales, vendorSalesByCurrency } from "../currency-reports"

const FROM = new Date("2026-12-01T00:00:00Z"), TO = new Date("2026-12-31T00:00:00Z")
const order = (currency_code: string, total: string) => ({ status: "pending", currency_code, total, created_at: "2026-12-02T10:00:00.000Z", items: [{ title: "Tea", quantity: 1, unit_price: total }], payment_collections: [] })
const mixedSummary = () => summariseSales([order("bhd", "10.101"), order("usd", "20.20"), order("jpy", "5000")], FROM, TO)
const bhdSummary = () => summariseSales([order("bhd", "10.101")], FROM, TO)
const share = (currency_code: string, subtotal: string, vendor_id = "v1") => ({ vendor_id, currency_code, subtotal, commission: "1", payout: "2", status: "fulfilled" })

async function call(handler: any, capability: string, headers: Record<string, any>, body: any = { tenant: "shop" }) {
  let out: any, status = 0
  const res: any = { setHeader: () => res, status: (s: number) => { status = s; return res }, json: (b: any) => { out = b } }
  await handler({ params: { capability }, headers, query: {}, body, scope: {} } as any, res)
  return { status, body: out }
}

beforeEach(() => { mockState.resolveTenant = jest.fn(async () => ({ default_currency_code: "bhd" })) })

describe("legacy layer never turns a successful read into a server error", () => {
  const compare = () => ({ businesses: [compareRow({ handle: "a", name: "A", default_currency_code: "bhd" }, bhdSummary())] })
  it.each([["absent", undefined], ["a number", 7], ["an object", { handle: "a" }], ["an array", ["a"]], ["null", null]])("compare_businesses with a tenant that is %s still answers 200", async (_n, tenant) => {
    mockState.data = compare()
    mockState.resolveTenant = jest.fn(async (_s: any, ref: any) => { if (typeof ref !== "string") throw new TypeError("ref.startsWith is not a function"); return { default_currency_code: "bhd" } })
    const r = await call(appPost, "reports.compare_businesses", {}, { tenant })
    expect(r.status).toBe(200)
    expect(r.body.data).toBe(mockState.data)
    expect(mockState.resolveTenant).not.toHaveBeenCalled()
  })
  it("a mixed-currency comparison is still the deliberate 403 for a legacy client, not a 500", async () => {
    mockState.data = { businesses: [compareRow({ handle: "a", name: "A", default_currency_code: "bhd" }, mixedSummary())] }
    const r = await call(appPost, "reports.compare_businesses", {}, { tenant: 7 })
    expect(r.status).toBe(403)
    expect(r.body.error).toMatchObject({ code: "forbidden", details: { reason: "app_update_required", legacy_currency_view: true } })
  })
  it("a tenant lookup that throws leaves the vendor list answered, with sales removed rather than guessed", async () => {
    mockState.data = [vendorSalesByCurrency([share("bhd", "10.100")])]
    mockState.resolveTenant = jest.fn(async () => { throw new Error("db down") })
    const r = await call(appPost, "marketplace.vendors.list", {})
    expect(r.status).toBe(200)
    expect(r.body.data[0].sales_30d).toBeNull()
    expect(r.body.meta.legacy_currency_view).toBe(true)
  })
  it("only the vendor list resolves the business at all (no extra query for the other reports)", async () => {
    mockState.data = bhdSummary()
    await call(appPost, "reports.sales_summary", {})
    expect(mockState.resolveTenant).not.toHaveBeenCalled()
  })
})

describe("the opt-in header", () => {
  it.each([
    ["grouped", true], ["GROUPED", true], ["  Grouped  ", true], [["grouped"], true], [["grouped", "legacy"], true],
    ["legacy", false], ["", false], ["   ", false], ["grouped, grouped", false], ["grouped, completeness", true], ["grouped,completeness", true], ["completeness", false], ["completeness, grouped", false], ["groupedx", false], [["legacy", "grouped"], false], [undefined, false],
  ])("%j -> grouped view %s", async (value, grouped) => {
    mockState.data = mixedSummary()
    const headers: any = value === undefined ? {} : { "x-sedra-currency-reports": value }
    const r = await call(appPost, "reports.sales_summary", headers)
    if (grouped) { expect(r.status).toBe(200); expect(r.body.data).toBe(mockState.data); expect(r.body.meta.legacy_currency_view).toBeUndefined() }
    else { expect(r.status).toBe(403); expect(r.body.error.details.reason).toBe("app_update_required") }
  })
  it("/sedra/app and /foulad/app are one handler and answer identically", async () => {
    expect(sedraAppPost).toBe(appPost)
    mockState.data = mixedSummary()
    const a = await call(sedraAppPost, "reports.sales_summary", {})
    const b = await call(appPost, "reports.sales_summary", {})
    expect(a).toEqual(b)
    expect(a.status).toBe(403)
  })
  it("single-currency answers are untouched and unmarked, with or without the header", async () => {
    mockState.data = bhdSummary()
    for (const headers of [{}, { "x-sedra-currency-reports": "grouped" }]) {
      const r = await call(appPost, "reports.sales_summary", headers)
      expect(r.status).toBe(200)
      expect(r.body.data).toBe(mockState.data)
      expect(r.body.meta).toEqual({ request_id: "r" })
    }
  })
  it("payouts with one mixed vendor are refused for a legacy client and served grouped to the opted-in one", async () => {
    mockState.data = { vendors: payoutLines([share("bhd", "10.100"), { ...share("usd", "1000.00"), status: "open" }]).lines }
    expect((await call(appPost, "marketplace.payouts.summary", {})).status).toBe(403)
    expect((await call(appPost, "marketplace.payouts.summary", { "x-sedra-currency-reports": "grouped" })).status).toBe(200)
  })
  it("a capability outside the four is never touched", async () => {
    mockState.data = { anything: 1 }
    const r = await call(appPost, "reports.business_overview", {})
    expect(r.body.data).toBe(mockState.data)
    expect(r.body.meta.legacy_currency_view).toBeUndefined()
  })
})

describe("vendor list marker", () => {
  it("is set only when a vendor's sales were removed, and the BHD-only vendor keeps its number", async () => {
    mockState.data = [vendorSalesByCurrency([share("bhd", "10.100")])]
    const keep = await call(appPost, "marketplace.vendors.list", {})
    expect(keep.body.data[0].sales_30d).toBe(10.1)
    expect(keep.body.meta.legacy_currency_view).toBeUndefined()
    mockState.data = [vendorSalesByCurrency([share("bhd", "10.100"), share("usd", "5.00")])]
    const cut = await call(appPost, "marketplace.vendors.list", {})
    expect(cut.body.data[0].sales_30d).toBeNull()
    expect(cut.body.meta.legacy_currency_view).toBe(true)
  })
})

describe("agent route and MCP gateway path: grouped without any header", () => {
  it.each([["foulad", foulad_agent], ["sedra", sedra_agent]])("%s agent route returns the grouped shape when the header is absent", async (_n, handler) => {
    mockState.data = mixedSummary()
    for (const headers of [{}, { "x-foulad-channel": "mcp" }]) {
      const r = await call(handler, "reports.sales_summary", headers)
      expect(r.status).toBe(200)
      expect(r.body.data.mixed_currency).toBe(true)
      expect(r.body.data.currencies.map((c: any) => c.currency_code)).toEqual(["bhd", "jpy", "usd"])
      expect(r.body.meta.legacy_currency_view).toBeUndefined()
    }
  })
})

describe("kill switch", () => {
  const load = (value: string | undefined) => {
    const prev = process.env.SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK
    if (value === undefined) delete process.env.SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK; else process.env.SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK = value
    try { let m: any; jest.isolateModules(() => { m = require("../app-client") }); return m.LEGACY_CURRENCY_REPORTS_FALLBACK as boolean } finally { if (prev === undefined) delete process.env.SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK; else process.env.SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK = prev }
  }
  it("defaults to on and is turned off only by an explicit false-like value", () => {
    expect(load(undefined)).toBe(true)
    expect(load("")).toBe(true)
    expect(load("true")).toBe(true)
    expect(load("garbage")).toBe(true)
    for (const v of ["false", "FALSE", " false ", "0", "off", "no"]) expect(load(v)).toBe(false)
  })
  it("switched off, a header-less client gets the grouped answer (null legacy money, no refusal, no marker)", async () => {
    process.env.SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK = "false"
    try {
      let handler: any
      jest.isolateModules(() => { handler = require("../../../api/foulad/app/invoke/[capability]/route").POST })
      mockState.data = mixedSummary()
      const r = await call(handler, "reports.sales_summary", {})
      expect(r.status).toBe(200)
      expect(r.body.data.revenue).toBeNull()
      expect(r.body.data.mixed_currency).toBe(true)
      expect(r.body.meta.legacy_currency_view).toBeUndefined()
    } finally { delete process.env.SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK }
  })
})
