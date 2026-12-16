import { lookupRegistration, registerRegistryProvider, registryDate, registryProvider, registryUsage } from "../onboarding/business-registry"
import { invalidatePolicy } from "../onboarding/policy"

/** Registry provider selection, budgets and the Edge adapter, with an in-memory module and a mocked Edge API. */
function container(settings: Record<string, unknown> = {}) {
  const lookups: any[] = []
  const svc = {
    listOnboardingSettings: async () => Object.entries(settings).map(([key, value]) => ({ key, value: { value } })),
    listRegistryLookups: async (f: any) => lookups.filter((l) => l.registration_number === f.registration_number && l.provider === f.provider).slice(-1),
    listAndCountRegistryLookups: async (f: any) => { const r = lookups.filter((l) => l.provider === f.provider && l.fetched_at >= f.fetched_at.$gte); return [r, r.length] },
    createRegistryLookups: async (row: any) => { lookups.push(row); return row },
  }
  return { c: { resolve: () => svc }, lookups }
}
const CR = { country: "bh", licence_type: "cr", registration_number: "136137" }
const EDGE_OK = { cr_number: "136137", branch_number: "1", name_en: "Example Trading", name_ar: "مثال", company_type: "W.L.L", status: "ACTIVE", registration_date: "15/01/2020", expiry_date: "15/01/2099", address: { building: "1", road: "2", block: "322", area: "Hoora" }, activities: [{ isic4_code: "4719", name: "Retail sale" }], shareholders: [{ name_en: "A Partner" }], authorized_signatories: [{ name_en: "A Signatory" }], branches: [{ branch_number: "2", status: "ACTIVE", name: "Branch 2" }] }

describe("registry providers", () => {
  const env = { ...process.env }
  let fetchMock: jest.Mock
  beforeEach(() => {
    invalidatePolicy()
    fetchMock = jest.fn(async () => ({ ok: true, status: 200, json: async () => EDGE_OK }))
    ;(global as any).fetch = fetchMock
    delete process.env.SEDRA_REGISTRY_EDGE
    process.env.EDGE_API_KEY = "sk_test_unit"
  })
  afterEach(() => { process.env = { ...env } })

  it("defaults to manual verification: no budget means no paid call", async () => {
    const { c } = container()
    const r = await lookupRegistration(c, CR, "user_1", { live: true })
    expect(r.outcome).toBe("manual_only")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Edge is never called when switched off or without a key, even with a budget", async () => {
    process.env.SEDRA_REGISTRY_EDGE = "disabled"
    const { c } = container({ registry_providers: { bh_sijilat: { providers: ["edge_bh", "manual"], daily_limit: 10, monthly_unit_budget: 1000 } } })
    expect((await lookupRegistration(c, CR, "user_1", { live: true })).outcome).toBe("manual_only")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("enabled Edge within budget: maps the record, branches and listed people; caches", async () => {
    const { c } = container({ registry_providers: { bh_sijilat: { providers: ["edge_bh", "manual"], daily_limit: 10, monthly_unit_budget: 1000 } } })
    const r = await lookupRegistration(c, CR, "user_1", { live: true })
    expect(r.outcome).toBe("found")
    expect(r.source.provider).toBe("edge_bh")
    expect(r.records[0]).toMatchObject({ registration_number: "136137", branch_number: "1", name_en: "Example Trading", status: "active", registered_at: "2020-01-15", expires_at: "2099-01-15" })
    expect(r.records[0].listed_people).toEqual([{ name: "A Partner", role: "partner" }, { name: "A Signatory", role: "authorized_signatory" }])
    expect(r.records[1]).toMatchObject({ branch_number: "2", status: "active" })
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.edge.bh/api/v1/services/cr/bh/lookup/136137?branch=1&lang=EN")
    expect(fetchMock.mock.calls[0][1].headers.authorization).toBe("Bearer sk_test_unit")
    const again = await lookupRegistration(c, CR, "user_1", { live: true })
    expect(again.cached).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("test identities and test businesses never make a paid call, even fresh and live; cached results still served", async () => {
    const { c } = container({ registry_providers: { bh_sijilat: { providers: ["edge_bh", "manual"], daily_limit: 10, monthly_unit_budget: 1000 } } })
    const blocked: any = await lookupRegistration(c, CR, "reviewer:qa", { fresh: true, live: true, noPaid: true })
    expect(blocked.outcome).toBe("manual_only")
    expect(blocked.limited_by).toEqual(["test_identity:no_paid_lookups"])
    expect(fetchMock).not.toHaveBeenCalled()
    await lookupRegistration(c, CR, "reviewer_1", { live: true })
    const cached = await lookupRegistration(c, CR, "reviewer:qa", { fresh: true, live: true, noPaid: true })
    expect(cached.cached).toBe(true)
    expect(cached.outcome).toBe("found")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("a provider without a declared unitCost (bh_sijilat once authorized) counts as paid: test identities never reach it, merchants do not trigger it", async () => {
    // bh_sijilat declares no unitCost; simulate authorized access with a fetcher (the env switch is restored after the test).
    const fetchRegistration = jest.fn(async () => ({ outcome: "found" as const, records: [] }))
    const original = registryProvider("bh_sijilat")!
    expect(original.unitCost).toBeUndefined()
    try {
    registerRegistryProvider({ id: "bh_sijilat", name: "Sijilat (unit test, authorized)", country: "bh", publicUrl: null, mode: () => (process.env.SEDRA_REGISTRY_BH_SIJILAT === "authorized" ? "authorized_api" : "manual"), fetchRegistration })
    process.env.SEDRA_REGISTRY_BH_SIJILAT = "authorized"
    const { c } = container({ registry_providers: { bh_sijilat: { providers: ["sijilat_direct", "manual"], daily_limit: 10, monthly_unit_budget: 1000 } } })
    const qa: any = await lookupRegistration(c, CR, "reviewer:qa", { fresh: true, live: true, noPaid: true })
    expect(qa.outcome).toBe("manual_only")
    expect(qa.limited_by).toEqual(["test_identity:no_paid_lookups"])
    const merchant: any = await lookupRegistration(c, CR, "merchant_1")
    expect(merchant.limited_by).toEqual(["live_lookups:reviewers_only"])
    expect(fetchRegistration).not.toHaveBeenCalled()
    // An authorized reviewer lookup within budget still works.
    await lookupRegistration(c, CR, "reviewer_1", { live: true })
    expect(fetchRegistration).toHaveBeenCalledTimes(1)
    expect((await registryUsage(c)).providers.find((p: any) => p.provider === "bh_sijilat").unit_cost).toBe(1)
    } finally {
      registerRegistryProvider(original)
    }
    expect(registryProvider("bh_sijilat")).toBe(original)
  })

  it("daily limit and monthly budget stop paid calls and fall back to manual", async () => {
    const { c } = container({ registry_providers: { bh_sijilat: { providers: ["edge_bh", "manual"], daily_limit: 1, monthly_unit_budget: 1000 } } })
    await lookupRegistration(c, CR, "user_1", { live: true })
    const r: any = await lookupRegistration(c, { ...CR, registration_number: "136139" }, "user_1", { live: true })
    expect(r.outcome).toBe("manual_only")
    expect(r.limited_by).toEqual(["edge_bh:daily_limit"])
    invalidatePolicy()
    const { c: c2 } = container({ registry_providers: { bh_sijilat: { providers: ["edge_bh", "manual"], daily_limit: 10, monthly_unit_budget: 15 } } })
    await lookupRegistration(c2, CR, "user_1", { live: true })
    const r2: any = await lookupRegistration(c2, { ...CR, registration_number: "136139" }, "user_1", { live: true })
    expect(r2.limited_by).toEqual(["edge_bh:monthly_budget"])
  })

  it("not found and outages are reported honestly", async () => {
    const { c } = container({ registry_providers: { bh_sijilat: { providers: ["edge_bh", "manual"], daily_limit: 10, monthly_unit_budget: 1000 } } })
    fetchMock.mockImplementationOnce(async () => ({ ok: false, status: 404, json: async () => ({}) }))
    expect((await lookupRegistration(c, CR, "user_1", { live: true })).outcome).toBe("not_found")
    fetchMock.mockImplementationOnce(async () => ({ ok: false, status: 500, json: async () => ({}) }))
    expect((await lookupRegistration(c, { ...CR, registration_number: "136139" }, "user_1", { live: true })).outcome).toBe("unavailable")
  })

  it("Sijilat.io cannot be enabled; usage report lists providers and limits", async () => {
    const { c } = container({ registry_providers: { bh_sijilat: { providers: ["sijilat_io", "manual"], daily_limit: 10, monthly_unit_budget: 1000 } } })
    expect((await lookupRegistration(c, CR, "user_1", { live: true })).outcome).toBe("manual_only")
    fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ balance: 490 }) }))
    const u = await registryUsage(c)
    const edge = u.providers.find((p: any) => p.provider === "edge_bh")
    expect(edge).toMatchObject({ enabled: true, unit_cost: 10, provider_balance: 490 })
    expect(u.providers.find((p: any) => p.provider === "sijilat_io").enabled).toBe(false)
  })

  it("merchants never trigger paid live calls by default (reviewers only); cached results are still served", async () => {
    const { c } = container({ registry_providers: { bh_sijilat: { providers: ["edge_bh", "manual"], daily_limit: 10, monthly_unit_budget: 1000 } } })
    const m: any = await lookupRegistration(c, CR, "merchant_1")
    expect(m.outcome).toBe("manual_only")
    expect(m.limited_by).toEqual(["live_lookups:reviewers_only"])
    expect(fetchMock).not.toHaveBeenCalled()
    await lookupRegistration(c, CR, "reviewer_1", { live: true })
    const cached = await lookupRegistration(c, CR, "merchant_1")
    expect(cached.cached).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("registry dates: DD/MM/YYYY becomes ISO; impossible or unknown formats become null (never guessed)", () => {
    expect(registryDate("15/01/2023")).toBe("2023-01-15")
    expect(registryDate("2023-01-15")).toBe("2023-01-15")
    expect(registryDate("31/02/2023")).toBeNull()
    expect(registryDate("Jan 2023")).toBeNull()
    expect(registryDate(null)).toBeNull()
  })
})
