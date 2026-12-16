jest.mock("../scope", () => ({ TenantScope: { assertProduct: jest.fn() }, tenantCategoryIds: jest.fn(async () => []), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { DATASET, Dataset, GCC, hijriOf, occurrencesIn, windowOf, countryOfTenant, syncOccurrences, createMerchantEvent, upcoming } from "../calendar"
import { TENANT_MODULE } from "../../../modules/tenant"
import { LIMITS, Overlay, PACKS, contrastRatio, isLive, onAccent, packOf, snapshotHash } from "../campaigns"
import { getCapability, listCapabilities, listEnabledCapabilities } from "../capabilities"
import { runCampaigns } from "../../../jobs/campaigns"
import { approvalPresentation } from "../approval-kinds"
import { prominenceOf, actionRefOf, targetOf } from "../notification-meta"
import { specialistForCapability } from "../office"

const ev = (key: string) => DATASET.events.find((e) => e.key === key)!

describe("Commerce Calendar dataset v1 (D5)", () => {
  it("is valid and GCC-first: every event names GCC countries and a known recurrence", () => {
    expect(() => Dataset.parse(DATASET)).not.toThrow()
    expect(new Set(DATASET.events.map((e) => e.key)).size).toBe(DATASET.events.length)
    for (const e of DATASET.events) for (const c of e.countries) expect(GCC).toContain(c)
    for (const k of ["bh_national_day", "qa_national_day", "new_year", "valentines_day", "sa_founding_day", "kw_national_days", "ramadan", "gergaoon", "eid_al_fitr", "mothers_day", "eid_al_adha", "hijri_new_year", "back_to_school", "sa_national_day", "singles_day", "om_national_day", "white_friday", "cyber_monday", "ae_national_day"]) expect(ev(k)).toBeTruthy()
  })

  it("every Hijri event, and every date still to verify, is tentative", () => {
    for (const e of DATASET.events.filter((x) => x.recurrence.type === "hijri")) expect(e.tentative).toBe(true)
    expect(ev("om_national_day").tentative).toBe(true)
    expect(ev("back_to_school").tentative).toBe(true)
    expect(ev("bh_national_day").tentative).toBe(false)
  })

  it("Bahrain National Day runs 16 Dec 00:00 to 18 Dec 00:00 Asia/Bahrain", () => {
    const [o] = occurrencesIn(ev("bh_national_day").recurrence, 2026)
    expect(o).toEqual({ starts_on: "2026-12-16", ends_on: "2026-12-17" })
    const w = windowOf({ ...o, timezone: "Asia/Bahrain" })
    expect(w.starts_at.toISOString()).toBe("2026-12-15T21:00:00.000Z")
    expect(w.ends_at.toISOString()).toBe("2026-12-17T21:00:00.000Z")
  })

  it("New Year runs 31 Dec 00:00 to 2 Jan 00:00", () => {
    const [o] = occurrencesIn(ev("new_year").recurrence, 2026)
    expect(o).toEqual({ starts_on: "2026-12-31", ends_on: "2027-01-01" })
    expect(windowOf({ ...o, timezone: "Asia/Bahrain" }).ends_at.toISOString()).toBe("2027-01-01T21:00:00.000Z")
  })

  it("computes Hijri dates locally with Umm al-Qura (no API)", () => {
    expect(hijriOf("2027-02-08")).toEqual({ year: 1448, month: 9, day: 1 })
    expect(occurrencesIn(ev("ramadan").recurrence, 2027)).toEqual([{ starts_on: "2027-02-08", ends_on: "2027-03-08" }])
    expect(occurrencesIn(ev("gergaoon").recurrence, 2027)).toEqual([{ starts_on: "2027-02-22", ends_on: "2027-02-22" }])
    expect(occurrencesIn(ev("eid_al_fitr").recurrence, 2027)).toEqual([{ starts_on: "2027-03-09", ends_on: "2027-03-10" }])
    expect(occurrencesIn(ev("eid_al_adha").recurrence, 2027)[0].starts_on).toBe("2027-05-16")
    expect(occurrencesIn(ev("hijri_new_year").recurrence, 2027)[0].starts_on).toBe("2027-06-06")
  })

  it("rule-based dates: White Friday is the day after the 4th Thursday of November; Cyber Monday 3 days later", () => {
    expect(occurrencesIn(ev("white_friday").recurrence, 2026)[0].starts_on).toBe("2026-11-27")
    expect(occurrencesIn(ev("cyber_monday").recurrence, 2026)[0].starts_on).toBe("2026-11-30")
    expect(occurrencesIn(ev("white_friday").recurrence, 2027)[0].starts_on).toBe("2027-11-26")
  })

  it("the business country comes from settings, then the timezone, then Bahrain", () => {
    expect(countryOfTenant({ settings: { country: "sa" } })).toBe("SA")
    expect(countryOfTenant({ timezone: "Asia/Dubai" })).toBe("AE")
    expect(countryOfTenant({ timezone: "Europe/London" })).toBe("BH")
  })

  it("occurrences are 18 months ahead, Hijri ones tentative, and confirmed rows are never recomputed", async () => {
    const rows: any[] = []
    const svc = {
      listCalendarOccurrences: async (f: any) => rows.filter((r) => r.event_key === f.event_key && r.tenant_id === f.tenant_id && f.year.includes(r.year)),
      createCalendarOccurrences: async (d: any) => { rows.push({ id: `o${rows.length}`, ...d }); return d },
      updateCalendarOccurrences: async (d: any) => Object.assign(rows.find((r) => r.id === d.id), d),
    }
    const c = { resolve: () => svc }
    const now = new Date("2026-12-01T08:00:00Z")
    await syncOccurrences(c, [{ ...ev("ramadan"), tenant_id: null }, { ...ev("bh_national_day"), tenant_id: null }], now)
    expect(rows.filter((r) => r.event_key === "ramadan").every((r) => r.status === "tentative" && r.confidence === "computed")).toBe(true)
    expect(rows.find((r) => r.event_key === "bh_national_day" && r.year === 2026)).toMatchObject({ status: "confirmed", timezone: "Asia/Bahrain" })
    expect(rows.some((r) => r.starts_on > "2028-06-30")).toBe(false)
    const ram = rows.find((r) => r.event_key === "ramadan" && r.country === "BH" && r.year === 2027)
    Object.assign(ram, { starts_on: "2027-02-09", status: "confirmed", confirmed_at: new Date() })
    const before = rows.length
    await syncOccurrences(c, [{ ...ev("ramadan"), tenant_id: null }], now)
    expect(rows.length).toBe(before)
    expect(ram.starts_on).toBe("2027-02-09")
  })

  it("upcoming gives event_id only on the business's own (merchant) events, equal to the created id; null on Sedra events and the anniversary", async () => {
    const T = "ten_1"
    const events: any[] = [], occs: any[] = []
    const match = (r: any, f: any) => Object.entries(f).every(([k, v]) => (v && typeof v === "object" && !Array.isArray(v) ? true : Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
    const svc = {
      listCalendarPreferences: async () => [],
      listCalendarEvents: async (f: any) => events.filter((r) => match(r, f)),
      createCalendarEvents: async (d: any) => { const r = { id: `evt_${events.length + 1}`, ...d }; events.push(r); return r },
      listCalendarOccurrences: async (f: any) => occs.filter((r) => match(r, f)),
      createCalendarOccurrences: async (d: any) => { occs.push({ id: `occ_${occs.length + 1}`, ...d }); return d },
      updateCalendarOccurrences: async () => ({}),
    }
    const tenantSvc = { retrieveTenant: async () => ({ id: T, timezone: "Asia/Bahrain", settings: { country: "BH" }, created_at: "2024-12-20T00:00:00Z", industry: null }) }
    const c: any = { resolve: (k: string) => (k === TENANT_MODULE ? tenantSvc : svc) }
    const now = new Date("2026-12-01T08:00:00Z")
    // a Sedra (dataset) event, and one of this business's own
    events.push({ id: "evt_ds", tenant_id: null, key: "bh_national_day", source: "dataset", kind: "national", name: { en: "National Day" }, industries: [], tier: 1, lead_days: 21, suggested_packs: [] })
    occs.push({ id: "occ_ds", tenant_id: null, event_key: "bh_national_day", country: "BH", starts_on: "2026-12-16", ends_on: "2026-12-17", timezone: "Asia/Bahrain", status: "confirmed", confidence: "fixed" })
    const created = await createMerchantEvent(c, T, { key: "sale", name: { en: "Our sale" }, recurrence: { type: "once", starts_on: "2026-12-10", ends_on: "2026-12-12" }, lead_days: 7 }, now)
    const out = await upcoming(c, T, { from: "2026-12-01", to: "2026-12-31" }, now)
    const mine = out.items.find((i) => i.event_key === created.key)!
    expect(mine).toMatchObject({ source: "merchant", event_id: created.id })
    const sedra = out.items.find((i) => i.event_key === "bh_national_day")!
    expect(sedra.source).toBe("dataset")
    expect(sedra.event_id).toBeNull()
    const anniv = out.items.find((i) => i.event_key === "business_anniversary")!
    expect(anniv.occurrence_id).toBeNull()
    expect(anniv.event_id).toBeNull()
    // another business's event never carries an id here
    expect((await upcoming(c, "ten_2", { from: "2026-12-01", to: "2026-12-31" }, now)).items.some((i) => i.event_id)).toBe(false)
  })
})

describe("Campaign packs and overlay (D5)", () => {
  it("has the two reference packs; every accent gives ≥ 4.5:1 text", () => {
    expect(packOf("bh-national-day", 1)).toBeTruthy()
    expect(packOf("new-year", 1)).toBeTruthy()
    expect(packOf("bh-national-day")!.overlay.accent).toBe("#CE1126")
    for (const p of PACKS) for (const a of p.accent_options) expect(contrastRatio(a, onAccent(a)!)).toBeGreaterThanOrEqual(4.5)
    expect(onAccent("#C9A227")).toBe("#111111")
    expect(onAccent("#CE1126")).toBe("#FFFFFF")
    expect(onAccent("#777777")).toBeNull()
  })

  it("packs are light and contain no prices, discounts or claims", () => {
    for (const p of PACKS) {
      const text = JSON.stringify(p.overlay)
      expect(text).not.toMatch(/\d+\s*%|%|\bBHD\b|\bSAR\b|\bAED\b|د\.ب|خصم|discount|sale|off\b|\bfree\b|\bbest\b|cheapest|#1\b/i)
      for (const v of Object.values(p.overlay.announcement)) expect(String(v).length).toBeLessThanOrEqual(LIMITS.announcement_max_chars)
      expect(p.overlay.featured!.product_ids!.length).toBeLessThanOrEqual(LIMITS.featured_max_products)
    }
    expect(packOf("bh-national-day")!.locale_first).toBe("ar")
    expect(packOf("new-year")!.overlay.featured!.source).toBe("newest_in_stock")
    expect(Overlay.safeParse({ announcement: { en: "x" }, featured: { source: "top_sellers_in_stock" } }).success).toBe(false)
  })

  it("the overlay accepts only media-library images, in-store links and at most 8 products", () => {
    const ok = { announcement: { en: "Hello" } }
    expect(Overlay.safeParse(ok).success).toBe(true)
    expect(Overlay.safeParse({ announcement: {} }).success).toBe(false)
    expect(Overlay.safeParse({ announcement: { en: "x".repeat(91) } }).success).toBe(false)
    expect(Overlay.safeParse({ ...ok, banner: { title: { en: "t" }, image_url: "https://evil.example/x.jpg" } }).success).toBe(false)
    expect(Overlay.safeParse({ ...ok, banner: { title: { en: "t" }, image_url: "https://media.sedra.one/ten_1/a.webp" } }).success).toBe(true)
    expect(Overlay.safeParse({ ...ok, banner: { title: { en: "t" }, cta: { label: { en: "Go" }, href: "https://evil.example" } } }).success).toBe(false)
    expect(Overlay.safeParse({ ...ok, banner: { title: { en: "t" }, cta: { label: { en: "Go" }, href: "javascript:alert(1)" } } }).success).toBe(false)
    expect(Overlay.safeParse({ ...ok, banner: { title: { en: "t" }, cta: { label: { en: "Go" }, href: "/products?category=abc" } } }).success).toBe(true)
    expect(Overlay.safeParse({ ...ok, featured: { source: "merchant_pick", product_ids: Array.from({ length: 9 }, (_, i) => `prod_${i}`) } }).success).toBe(false)
    expect(Overlay.safeParse({ ...ok, extra: 1 }).success).toBe(false)
  })

  it("the snapshot covers overlay, window and pack, not the title", () => {
    const cp = { overlay: { announcement: { en: "Hi" } }, starts_at: new Date("2026-12-15T21:00:00Z"), ends_at: new Date("2026-12-17T21:00:00Z"), timezone: "Asia/Bahrain", pack_id: "bh-national-day", pack_version: 1, title: "A" }
    const h = snapshotHash(cp)
    expect(snapshotHash({ ...cp, title: "B" })).toBe(h)
    expect(snapshotHash({ ...cp, overlay: { announcement: { en: "Hi!" } } })).not.toBe(h)
    expect(snapshotHash({ ...cp, ends_at: new Date("2026-12-18T21:00:00Z") })).not.toBe(h)
  })

  it("an overlay is live only scheduled or active, inside [starts_at, ends_at), and only the approved snapshot", () => {
    const cp: any = { state: "scheduled", overlay: { announcement: { en: "Hi" } }, starts_at: new Date("2026-12-15T21:00:00Z"), ends_at: new Date("2026-12-17T21:00:00Z"), timezone: "Asia/Bahrain", pack_id: null }
    cp.snapshot_hash = snapshotHash(cp)
    expect(isLive(cp, new Date("2026-12-15T20:59:59Z"))).toBe(false)
    expect(isLive(cp, new Date("2026-12-15T21:00:00Z"))).toBe(true)
    expect(isLive(cp, new Date("2026-12-17T20:59:59Z"))).toBe(true)
    expect(isLive(cp, new Date("2026-12-17T21:00:00Z"))).toBe(false)
    expect(isLive({ ...cp, state: "cancelled" }, new Date("2026-12-16T10:00:00Z"))).toBe(false)
    expect(isLive({ ...cp, state: "draft" }, new Date("2026-12-16T10:00:00Z"))).toBe(false)
    expect(isLive({ ...cp, overlay: { announcement: { en: "Changed" } } }, new Date("2026-12-16T10:00:00Z"))).toBe(false)
    // Hidden while its activation checks are failing and being retried (N3).
    expect(isLive({ ...cp, failure: { reason: "website_unpublished", attempts: 1 } }, new Date("2026-12-16T10:00:00Z"))).toBe(false)
    expect(isLive({ ...cp, failure: null }, new Date("2026-12-16T10:00:00Z"))).toBe(true)
  })
})

describe("Campaign governance (D5)", () => {
  const names = ["calendar.upcoming", "calendar.preferences.get", "calendar.preferences.set", "calendar.events.create", "calendar.events.delete", "campaigns.packs.list", "campaigns.list", "campaigns.get", "campaigns.history", "campaigns.create", "campaigns.update", "campaigns.preview_link", "campaigns.schedule", "campaigns.cancel", "campaigns.retry",
    // D6 campaign opportunities.
    "campaigns.opportunities.list", "campaigns.opportunities.get", "campaigns.opportunities.convert", "campaigns.opportunities.dismiss"]

  it("every calendar and campaign capability is behind the campaigns switch (on by default, SEDRA_DISABLE_CAMPAIGNS = off)", () => {
    for (const n of names) expect(getCapability(n)?.feature).toBe("campaigns")
    const off = listEnabledCapabilities({ SEDRA_DISABLE_CAMPAIGNS: "true" }).map((c) => c.name)
    for (const n of names) expect(off).not.toContain(n)
    const on = listEnabledCapabilities({}).map((c) => c.name)
    for (const n of names) expect(on).toContain(n)
    expect(listCapabilities().filter((c) => /^(calendar|campaigns)\./.test(c.name)).map((c) => c.name).sort()).toEqual([...names].sort())
  })

  it("scheduling is sensitive (an approval for assistants); cancel and retry are only proposed by assistants; reads are for viewers", () => {
    expect(getCapability("campaigns.schedule")!.action).toBe("sensitive")
    for (const n of ["campaigns.cancel", "campaigns.retry"]) expect(getCapability(n)!.apiClientApproval).toBeTruthy()
    for (const n of names.filter((x) => getCapability(x)!.action === "read")) expect(getCapability(n)!.minRole).toBe("viewer")
    for (const n of names.filter((x) => getCapability(x)!.action !== "read")) expect(getCapability(n)!.minRole).toBe("manager")
    for (const n of names) expect(getCapability(n)!.tenantScoped).toBe(true)
  })

  it("a schedule approval opens the website publishing review for the campaign, routed to marketing", () => {
    expect(approvalPresentation({ capability: "campaigns.schedule", tenant_id: "ten_1", input: { id: "camp_1", if_revision: 2 } })).toMatchObject({ kind: "website_publish", target: { type: "campaign", id: "camp_1" } })
    expect(specialistForCapability("campaigns.schedule")).toBe("marketing")
  })

  it("a failed campaign is a critical notification that asks for a decision", () => {
    expect(targetOf({ type: "campaign", campaign_id: "camp_1" })).toEqual({ kind: "campaign", id: "camp_1" })
    expect(prominenceOf({ type: "campaign", status: "failed", campaign_id: "camp_1" })).toEqual({ severity: "critical", requires_action: true })
    expect(actionRefOf({ type: "campaign", status: "failed", campaign_id: "camp_1" })).toBe("campaign:camp_1")
    expect(prominenceOf({ type: "campaign", status: "scheduled", campaign_id: "camp_1" })).toEqual({ severity: "info", requires_action: false })
  })

  it("the job does nothing at all with the kill switch set", async () => {
    const container = { resolve: jest.fn(() => { throw new Error("must not be called") }) }
    await expect(runCampaigns(container, { SEDRA_DISABLE_CAMPAIGNS: "1" })).resolves.toEqual({ skipped: "campaigns_disabled" })
    expect(container.resolve).not.toHaveBeenCalled()
  })
})
