/**
 * Live storefront state for the anonymous HTML cache: every way a storefront stops being public (unpublish, suspend,
 * commercial lock) changes what the Worker reads, at once and without waiting for the stamp memo, and an unreadable
 * state is an error, never "live".
 */
import { storefrontState, resetStateFlights, publicationOf } from "../storefront-state"
import { resetStampMemo } from "../storefront-cache-version"
import { FouladError } from "../errors"

let catIds = ["pcat_1"]
jest.mock("../scope", () => ({
  tenantCategoryIds: async () => catIds,
  TenantScope: { tenantOfSalesChannel: async () => "ten_1" },
}))
let commercial: any = { can_transact: true, reason: "verified", verification_status: "verified" }
let commercialFails = false
jest.mock("../onboarding/verification", () => ({
  commercialState: async () => { if (commercialFails) throw new Error("verification store down"); return commercial },
}))

const row = { ch_t: new Date(1), n_products: "1" }
let site: any
let listCalls = 0
let rawFails = false
function container() {
  const raw = async (sql: string) => { if (/^set local/.test(sql)) return { rows: [] }; if (rawFails) throw new Error("statement timeout"); return { rows: [row] } }
  return {
    resolve: (key: string) => {
      if (key === "foulad_website") return { listWebsites: async (_f: any, o: any) => { if (o?.select) listCalls++; return site ? [site] : [] } }
      return { raw, transaction: async (fn: any) => fn({ raw }) }
    },
  }
}
const tenant = { id: "ten_1", status: "active", updated_at: new Date(1_700_000_000_000) }
const read = (t: any = tenant) => storefrontState(container(), t, ["sc_1"], "https://sedra.one/shop")

beforeEach(() => {
  resetStampMemo(); resetStateFlights()
  catIds = ["pcat_1"]
  site = { id: "web_1", published_version: 3, unpublished_at: null }
  commercial = { can_transact: true, reason: "verified", verification_status: "verified" }
  commercialFails = false; rawFails = false; listCalls = 0
})

describe("storefront state (live publication and commercial state)", () => {
  it("reports live, unpublished and never published, from the website row", async () => {
    expect((await read()).state).toBe("live")
    site = { ...site, unpublished_at: new Date(1_700_000_500_000) }
    expect((await read()).state).toBe("unpublished")
    site = { id: "web_1", published_version: 0, unpublished_at: null }
    expect((await read()).state).toBe("never_published")
    expect(publicationOf(undefined)).toBe("never_published")
  })

  it("unpublish and republish change cache_version at once, even inside the stamp's 10 s memo (the stamp alone would not)", async () => {
    const live = await read()
    site = { ...site, unpublished_at: new Date(1_700_000_500_000) }
    const off = await read()
    expect(off.state).toBe("unpublished")
    expect(off.cache_version).not.toBe(live.cache_version)
    site = { ...site, unpublished_at: null }
    const back = await read()
    expect(back).toEqual(live)
  })

  it("a commercial lock (verification suspended, revoked, expired, not verified) changes cache_version and can_transact", async () => {
    const ok = await read()
    expect(ok.can_transact).toBe(true)
    for (const [reason, status] of [["verification_suspended", "suspended"], ["verification_revoked", "revoked"], ["licence_expired", "expired"], ["business_not_verified", "not_started"]]) {
      commercial = { can_transact: false, reason, verification_status: status }
      const locked = await read()
      expect(locked.can_transact).toBe(false)
      expect(locked.state).toBe("live")
      expect(locked.cache_version).not.toBe(ok.cache_version)
    }
    // Lifting the lock gives the original version back.
    commercial = { can_transact: true, reason: "verified", verification_status: "verified" }
    expect(await read()).toEqual(ok)
  })

  it("a change of the business record or website URL changes cache_version", async () => {
    const a = await read()
    expect((await read({ ...tenant, updated_at: new Date(1_700_000_000_001) })).cache_version).not.toBe(a.cache_version)
    expect((await storefrontState(container(), tenant, ["sc_1"], "https://shop.example.com")).cache_version).not.toBe(a.cache_version)
  })

  it("is read live on every call (not memoised): two sequential reads query the website twice", async () => {
    await read(); await read()
    expect(listCalls).toBe(2)
  })

  it("requests that overlap share one computation (single flight), and none is kept afterwards", async () => {
    const [a, b, c] = await Promise.all([read(), read(), read()])
    expect(listCalls).toBe(1)
    expect(b).toEqual(a); expect(c).toEqual(a)
    await read()
    expect(listCalls).toBe(2)
  })

  it("an unreadable publication or commercial state is an error (the Worker fails closed), never a default of live", async () => {
    commercialFails = true
    await expect(read()).rejects.toThrow("verification store down")
    commercialFails = false
    // The flight is gone after a failure: the next read works again.
    expect((await read()).state).toBe("live")
  })

  it("when the stamp cannot be computed (statement timeout) the state is still reported and cache_version is null", async () => {
    rawFails = true
    const r = await read()
    expect(r.state).toBe("live")
    expect(r.cache_version).toBeNull()
    site = { ...site, unpublished_at: new Date(1_700_000_500_000) }
    expect((await read()).state).toBe("unpublished")
  })
})

describe("suspension (storeTenant, in front of the state)", () => {
  const { storeTenant } = require("../../../api/store/foulad/_tenant")
  const req = (status: string) => ({
    publishable_key_context: { sales_channel_ids: ["sc_1"] },
    scope: { resolve: () => ({ retrieveTenant: async () => ({ id: "ten_1", status }) }) },
  })

  it("a suspended business has no state: the read is refused (403), so the Worker fails closed", async () => {
    await expect(storeTenant(req("suspended"))).rejects.toBeInstanceOf(FouladError)
    await expect(storeTenant(req("suspended"))).rejects.toMatchObject({ message: "This store is not available" })
    expect((await storeTenant(req("active"))).tenant.id).toBe("ten_1")
  })
})
