jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../erp/hooks", () => ({ afterMerchantDetailsChanged: jest.fn(async () => undefined) }))
import { getCapability } from "../capabilities"
import { BAHRAIN_VAT_RATE } from "../provision"
import { buildProfile } from "../erp/events"
import { ROUTE_COVERAGE } from "../mcp-coverage"
import { VAT_NUMBER_RE, normalizeVatNumber, setVatRegistration } from "../vat"
import { TAX_HISTORY_ENV, registrationIdOf, taxHistoryEnabled, vatWithHistoryStatement } from "../tax-history"
import { TENANT_MODULE } from "../../../modules/tenant"
import { TAX_JURISDICTIONS, TaxJurisdiction, assertRegistrableJurisdiction, jurisdictionInfo, listJurisdictions, numberFitsRule, rateOn, type TaxJurisdictionT } from "../tax-jurisdictions"
import { businessToday, parseDateParam, registrationHistoryOf, registrationStatus, taxRegistrationView } from "../tax-registration"

/** Country-aware tax contracts: catalog as data, registration status and history, reads by date, ERP pending state. */
const NOON = new Date("2026-12-11T09:00:00Z")
const tenant = (vat: any, extra: any = {}) => ({ id: "ten_1", timezone: "Asia/Bahrain", settings: vat === undefined ? {} : { vat, ...extra } })

describe("tax jurisdiction catalog", () => {
  it("Bahrain is the only validated entry and its data equals the existing behaviour", () => {
    expect(TAX_JURISDICTIONS.map((j) => j.code)).toEqual(["bh"])
    expect(new RegExp(TAX_JURISDICTIONS[0].number_rule.pattern).source).toBe(VAT_NUMBER_RE.source)
    expect(rateOn("bh", "2026-12-11")!.rate).toBe(String(BAHRAIN_VAT_RATE))
    expect(Number(rateOn("bh", "2026-12-11")!.rate)).toBe(10)
    for (const ok of ["200000000000003", "200 0000-0000 0003"]) expect(numberFitsRule("bh", ok)).toBe(normalizeVatNumber(ok) !== null)
    for (const bad of ["12345", "2000000000000031", "20000000000000A"]) expect(numberFitsRule("bh", bad)).toBe(false)
  })

  it("the rate is effective-dated: none before the first row, and a later row replaces an earlier one", () => {
    expect(rateOn("bh", "2021-12-31")).toBeNull()
    expect(rateOn("bh", "2022-01-01")!.rate).toBe("10")
    const two: TaxJurisdictionT[] = [TaxJurisdiction.parse({
      ...TAX_JURISDICTIONS[0], code: "xx",
      rates: [
        { treatment: "standard", name: { en: "A", ar: "A" }, rate: "5", effective_from: "2020-01-01", effective_to: "2023-12-31" },
        { treatment: "standard", name: { en: "B", ar: "B" }, rate: "7.5", effective_from: "2024-01-01", effective_to: null },
      ],
    })]
    expect(rateOn("xx", "2023-12-31", "standard", two)!.rate).toBe("5")
    expect(rateOn("xx", "2024-01-01", "standard", two)!.rate).toBe("7.5")
    expect(rateOn("xx", "2019-12-31", "standard", two)).toBeNull()
    expect(rateOn("xx", "2024-01-01", "zero_rated", two)).toBeNull()
    expect(rateOn("zz", "2024-01-01")).toBeNull()
  })

  it("public info carries authority, tax system and a format-check rule; unknown or unvalidated jurisdictions are refused", () => {
    const i = jurisdictionInfo("bh")!
    expect(i.authority.en).toMatch(/NBR/)
    expect(i.number_rule.kind).toBe("format_check")
    expect(listJurisdictions().map((j) => j.code)).toEqual(["bh"])
    expect(assertRegistrableJurisdiction("BH").code).toBe("bh")
    for (const code of ["ae", "sa", "", "zzz"]) expect(() => assertRegistrableJurisdiction(code)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "tax_jurisdiction_not_validated" }) }))
    const unvalidated = [TaxJurisdiction.parse({ ...TAX_JURISDICTIONS[0], code: "xx", validated: false })]
    expect(() => assertRegistrableJurisdiction("xx", unvalidated)).toThrow(expect.objectContaining({ code: "invalid_input" }))
    expect(listJurisdictions(unvalidated)).toHaveLength(1) // enabled but not validated: listed, not registrable
  })
})

describe("registration status and reads by date", () => {
  it("derives not_registered, scheduled, registered, deregistered", () => {
    expect(registrationStatus(tenant(undefined), "2026-12-11")).toBe("not_registered")
    expect(registrationStatus(tenant({ registered: true, number: "200000000000003" }), "2026-12-11")).toBe("registered")
    expect(registrationStatus(tenant({ registered: true, number: "200000000000003", effective_from: "2027-01-01" }), "2026-12-11")).toBe("scheduled")
    expect(registrationStatus(tenant({ registered: true, number: "200000000000003", effective_from: "2026-01-01" }), "2026-12-11")).toBe("registered")
    expect(registrationStatus(tenant({ registered: false, effective_from: "2024-01-01", effective_to: "2025-06-30" }), "2026-12-11")).toBe("deregistered")
  })

  it("answers registration and standard rate on a date with the same rule the expenses use (vatStatusOn)", () => {
    const t = tenant({ registered: true, number: "200000000000003", effective_from: "2024-03-01" })
    const v = taxRegistrationView(t, { date: "2024-02-29", now: NOON })
    expect(v.as_of).toMatchObject({ date: "2024-02-29", basis: "expense", registered: false, status: "not_registered", reason: "before_effective_from", standard_rate: expect.objectContaining({ rate: "10" }) })
    expect(taxRegistrationView(t, { date: "2024-03-01", now: NOON }).as_of).toMatchObject({ registered: true, reason: null })
    expect(taxRegistrationView(t, { now: NOON }).as_of).toBeUndefined()
    // A registration without a recorded start date is never assumed for a past date, and the checkout flag is unchanged.
    expect(taxRegistrationView(tenant({ registered: true, number: "200000000000003" }), { date: "2025-01-01", now: NOON }).as_of).toMatchObject({ date: "2025-01-01", basis: "expense", registered: null, status: "unknown", reason: "effective_from_unknown", supply: { registered: true, status: "registered", reason: null }, standard_rate: expect.objectContaining({ rate: "10" }) })
    expect(taxRegistrationView(t, { date: "2021-06-01", now: NOON }).as_of!.standard_rate).toBeNull()
  })

  it("default view for an existing business is jurisdiction bh with today's 10 percent and no ERP dates to sync", () => {
    const v = taxRegistrationView(tenant(undefined), { now: NOON })
    expect(v).toMatchObject({ jurisdiction: "bh", status: "not_registered", standard_rate: { rate: "10" }, erp_sync: { state: "not_applicable" } })
  })

  it("dated registrations are marked pending ERP support (nothing is sent)", () => {
    expect(taxRegistrationView(tenant({ registered: true, number: "200000000000003", effective_from: "2024-03-01" }), { now: NOON }).erp_sync.state).toBe("pending_erp_support")
    expect(taxRegistrationView(tenant({ registered: false, effective_to: "2025-06-30" }), { now: NOON }).erp_sync.state).toBe("pending_erp_support")
  })

  it("the ERP profile payload keeps exactly the fields the deployed ERP accepts", () => {
    const r = buildProfile({ tenant: { name: "Shop", settings: { erp_profile: { cr_number: "12345-1", address_line1: "Road 1", city: "Manama" } } }, vat: { registered: true, number: "200000000000003" }, names: { legal_en: "Shop" }, address: {} }, 3)
    if (!r.ok) throw new Error("profile")
    expect(Object.keys(r.profile.vat).sort()).toEqual(["number", "rate", "registered"])
    expect(r.profile.vat.rate).toBe(10)
  })

  it("parses the date parameter strictly", () => {
    expect(parseDateParam(undefined)).toBeUndefined()
    expect(parseDateParam("2026-02-28")).toBe("2026-02-28")
    for (const bad of ["2026-02-30", "26-01-01", "tomorrow", "2026-1-1"]) expect(() => parseDateParam(bad)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "invalid_date" }) }))
  })

  it("business today follows the business timezone", () => {
    expect(businessToday({ timezone: "Pacific/Kiritimati" }, new Date("2026-12-11T12:00:00Z"))).toBe("2026-12-12")
    expect(businessToday({ timezone: "Not/AZone" }, new Date("2026-12-11T23:59:00Z"))).toBe("2026-12-12") // unknown zone: Bahrain (UTC+3)
    expect(businessToday({}, new Date("2026-12-11T21:30:00Z"))).toBe("2026-12-12")
  })
})

describe("registration history", () => {
  it("shows today's record as one current_record entry when no history exists, and nothing for a never-registered business", () => {
    expect(registrationHistoryOf(tenant(undefined))).toEqual([])
    const h = registrationHistoryOf(tenant({ registered: true, number: "200000000000003", effective_from: "2024-01-01", updated_at: "2026-12-01T00:00:00.000Z", updated_by: "user:u1" }))
    expect(h).toEqual([expect.objectContaining({ jurisdiction: "bh", registered: true, number: "200000000000003", effective_from: "2024-01-01", recorded_by: "user:u1", source: "current_record" })])
  })

  it("lists recorded entries oldest first", () => {
    const e = (id: string) => ({ id, registration_id: "txr_1", version: 1, sedra_event_id: id, jurisdiction: "bh", registered: true, number: "200000000000003", effective_from: null, effective_to: null, recorded_at: "2026-12-01T00:00:00Z", recorded_by: "user:u1" })
    const h = registrationHistoryOf(tenant({ registered: true }, { vat_history: [e("a"), e("b")] }))
    expect(h.map((x) => x.id)).toEqual(["a", "b"])
    expect(h.every((x) => x.source === "history")).toBe(true)
  })

  it("the history flag is default off", () => {
    expect(taxHistoryEnabled({} as any)).toBe(false)
    for (const v of ["", "0", "false", "off"]) expect(taxHistoryEnabled({ [TAX_HISTORY_ENV]: v } as any)).toBe(false)
    for (const v of ["1", "true", "ON", "yes"]) expect(taxHistoryEnabled({ [TAX_HISTORY_ENV]: v } as any)).toBe(true)
  })

  const container = (t: any, pg: any) => ({ resolve: (k: string) => (k === TENANT_MODULE ? { retrieveTenant: async () => t } : k === "__pg_connection__" ? pg : { error: jest.fn(), info: jest.fn() }) }) as any

  it("flag off (no history requested): the original single statement, no history column touched", async () => {
    const pg = { raw: jest.fn(async () => ({ rows: [{ id: "ten_1" }] })) }
    await setVatRegistration(container({ id: "ten_1", settings: {} }, pg), "ten_1", { registered: true, number: "200000000000003" }, "user:u1")
    expect(pg.raw).toHaveBeenCalledTimes(1)
    expect((pg.raw.mock.calls[0] as any)[0]).not.toMatch(/vat_history/)
  })

  it("flag on: the registration and its history entry are written by ONE statement, with deterministic ids and a version", async () => {
    const pg = { raw: jest.fn(async () => ({ rows: [{ id: "ten_1" }] })) }
    await setVatRegistration(container({ id: "ten_1", settings: {} }, pg), "ten_1", { registered: true, number: "200000000000003", effective_from: "2024-01-01", history: { jurisdiction: "bh" } }, "user:u1")
    expect(pg.raw).toHaveBeenCalledTimes(1)
    const [sql, params] = pg.raw.mock.calls[0] as any
    expect(sql).toMatch(/'\{vat\}'/)
    expect(sql).toMatch(/'\{vat_history\}'/)
    expect(sql).toMatch(/'version', \(jsonb_array_length/)
    expect(sql).not.toMatch(/random|gen_random_uuid/)
    expect(JSON.parse(params[0])).toMatchObject({ registered: true, number: "200000000000003" })
    expect(JSON.parse(params[1])).toMatchObject({ registration_id: registrationIdOf("ten_1", "bh"), jurisdiction: "bh", registered: true, recorded_by: "user:u1", effective_from: "2024-01-01" })
    expect(params[2]).toBe(registrationIdOf("ten_1", "bh"))
    expect(params[4]).toBe("ten_1")
    expect(registrationIdOf("ten_1", "BH")).toBe(registrationIdOf("ten_1", "bh"))
    expect(registrationIdOf("ten_2", "bh")).not.toBe(registrationIdOf("ten_1", "bh"))
  })

  it("flag on: a POST that changes nothing appends no entry; a failing write surfaces the error", async () => {
    const same = { id: "ten_1", settings: { vat: { registered: true, number: "200000000000003", effective_from: "2024-01-01", effective_to: null } } }
    const pg = { raw: jest.fn(async () => ({ rows: [{ id: "ten_1" }] })) }
    await setVatRegistration(container(same, pg), "ten_1", { registered: true, number: "200000000000003", effective_from: "2024-01-01", history: { jurisdiction: "bh" } }, "user:u1")
    expect((pg.raw.mock.calls[0] as any)[0]).not.toMatch(/vat_history/)
    const bad = { raw: jest.fn(async () => { throw new Error("db down") }) }
    await expect(setVatRegistration(container({ id: "ten_1", settings: {} }, bad), "ten_1", { registered: true, number: "200000000000003", history: { jurisdiction: "bh" } }, "user:u1")).rejects.toThrow("db down")
    expect(vatWithHistoryStatement("ten_1", "{}", { jurisdiction: "bh", registered: false, number: null, effective_from: null, effective_to: null, recorded_by: "u" }).params).toHaveLength(5)
  })
})

describe("capabilities and coverage", () => {
  const ctx = (t: any) => ({ tenantId: "ten_1", container: { resolve: (k: string) => (k === TENANT_MODULE ? { retrieveTenant: async () => t } : undefined) } }) as any
  it("tax.registration.get is a manager-level read mapped from GET vat/history", async () => {
    const cap = getCapability("tax.registration.get")!
    expect(cap).toMatchObject({ action: "read", minRole: "manager", tenantScoped: true })
    expect(cap.humanOnly).toBeFalsy()
    expect(ROUTE_COVERAGE["GET vat/history"]).toEqual({ capability: "tax.registration.get" })
    const r: any = await cap.handler(ctx(tenant({ registered: true, number: "200000000000003", effective_from: "2024-03-01" })), { date: "2024-02-01" })
    expect(r.registration).toMatchObject({ registered: true, effective_from: "2024-03-01", jurisdiction: "bh", as_of: { registered: false, reason: "before_effective_from" } })
    expect(r.history).toHaveLength(1)
    expect(cap.input.safeParse({ date: "2024-02-01", other: 1 }).success).toBe(false)
    await expect(cap.handler(ctx(tenant(undefined)), { date: "nope" })).rejects.toMatchObject({ code: "invalid_input" })
  })
})
