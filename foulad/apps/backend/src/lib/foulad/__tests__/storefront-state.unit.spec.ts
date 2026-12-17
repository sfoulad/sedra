/**
 * Live storefront state, read by the Worker once per page view whatever the HTML cache flag: every way a storefront stops
 * being public (unpublish, suspend) or may not transact (commercial lock) changes what the Worker reads, at once and
 * without waiting for any memo, and an unreadable, slow or overloaded state is an error, never "live".
 */
import { storefrontState, resetStateFlights, publicationOf, STATE_MAX_CONCURRENT, STATE_TIMEOUT_MS } from "../storefront-state"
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
let tenantReads = 0
let tenantNow: any = tenant
const resolveTenant = async () => { tenantReads++; return tenantNow }
const url = async () => "https://sedra.one/shop"
const read = (t: any = tenant, stamp = true, sc = ["sc_1"]) => { tenantNow = t; return storefrontState(container(), sc, resolveTenant, url, { stamp }) }

beforeEach(() => {
  resetStampMemo(); resetStateFlights()
  catIds = ["pcat_1"]
  site = { id: "web_1", published_version: 3, unpublished_at: null }
  commercial = { can_transact: true, reason: "verified", verification_status: "verified" }
  commercialFails = false; rawFails = false; listCalls = 0; tenantReads = 0; tenantNow = tenant
  jest.useRealTimers()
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

  it("a commercial lock (verification suspended, revoked, expired, not verified) changes cache_version and live_version, and the answer carries no lock state", async () => {
    const ok = await read()
    expect(Object.keys(ok).sort()).toEqual(["cache_version", "live_version", "state"])
    for (const [reason, status] of [["verification_suspended", "suspended"], ["verification_revoked", "revoked"], ["licence_expired", "expired"], ["business_not_verified", "not_started"]]) {
      commercial = { can_transact: false, reason, verification_status: status }
      const locked = await read()
      expect(Object.keys(locked).sort()).toEqual(["cache_version", "live_version", "state"])
      expect(locked.state).toBe("live")
      expect(locked.live_version).not.toBe(ok.live_version)
      expect(locked.cache_version).not.toBe(ok.cache_version)
    }
    // Lifting the lock gives the original version back.
    commercial = { can_transact: true, reason: "verified", verification_status: "verified" }
    expect(await read()).toEqual(ok)
  })

  it("a change of the business record or website URL changes cache_version", async () => {
    const a = await read()
    expect((await read({ ...tenant, updated_at: new Date(1_700_000_000_001) })).cache_version).not.toBe(a.cache_version)
    tenantNow = tenant
    expect((await storefrontState(container(), ["sc_1"], resolveTenant, async () => "https://shop.example.com", { stamp: true })).cache_version).not.toBe(a.cache_version)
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

describe("storefront state: live_version, cost and bounds", () => {
  it("live_version covers publication, lock and tenant status only, and moves at once (also without the stamp)", async () => {
    const a = await read(tenant, false)
    expect(a.cache_version).toBeNull()
    expect(a.live_version).toMatch(/^[0-9a-f]{32}$/)
    expect((await read(tenant, false)).live_version).toBe(a.live_version)
    site = { ...site, unpublished_at: new Date(1_700_000_500_000) }
    expect((await read(tenant, false)).live_version).not.toBe(a.live_version)
    site = { ...site, unpublished_at: null }
    commercial = { can_transact: false, reason: "verification_suspended", verification_status: "suspended" }
    expect((await read(tenant, false)).live_version).not.toBe(a.live_version)
    commercial = { can_transact: true, reason: "verified", verification_status: "verified" }
    expect((await read({ ...tenant, status: "suspended" }, false)).live_version).not.toBe(a.live_version)
    // A change of the business record that is not publication, suspension or lock does not move it.
    expect((await read({ ...tenant, updated_at: new Date(1_700_000_000_099) }, false)).live_version).toBe(a.live_version)
  })

  it("without the stamp (HTML cache off) it does no catalog query and no website URL read, and one cheap set of lookups", async () => {
    let urls = 0, stamps = 0
    const spyRaw = async () => { stamps++; return { rows: [row] } }
    const c: any = { resolve: (k: string) => k === "foulad_website" ? { listWebsites: async () => { listCalls++; return [site] } } : { raw: spyRaw, transaction: async (fn: any) => fn({ raw: spyRaw }) } }
    tenantNow = tenant
    const r = await storefrontState(c, ["sc_1"], resolveTenant, async () => { urls++; return "x" }, { stamp: false })
    expect(r.state).toBe("live")
    expect({ urls, stamps, tenantReads, listCalls }).toEqual({ urls: 0, stamps: 0, tenantReads: 1, listCalls: 1 })
  })

  it("the tenant is resolved inside the single flight: a burst of overlapping requests does one tenant read", async () => {
    await Promise.all([read(), read(), read(), read()])
    expect(tenantReads).toBe(1)
  })

  it("a suspended business (resolveTenant refuses) is an error for every caller of the flight, never a state", async () => {
    const refuse = async () => { throw new FouladError("forbidden", "This store is not available") }
    const c = container()
    const results = await Promise.allSettled([storefrontState(c, ["sc_1"], refuse, url, { stamp: false }), storefrontState(c, ["sc_1"], refuse, url, { stamp: false })])
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"])
    // and the flight is gone: the next read after reinstatement works
    expect((await read()).state).toBe("live")
  })

  it("a read that exceeds the timeout answers 503 unavailable (storefront_state_timeout), never an old value", async () => {
    jest.useFakeTimers()
    try {
      const slow = () => new Promise<any>(() => {})
      const p = storefrontState(container(), ["sc_slow"], slow, url, { stamp: false })
      const assertion = expect(p).rejects.toMatchObject({ code: "unavailable", details: { reason: "storefront_state_timeout" } })
      await jest.advanceTimersByTimeAsync(STATE_TIMEOUT_MS + 1)
      await assertion
    } finally { jest.useRealTimers() }
  })

  it("above STATE_MAX_CONCURRENT computations in this process it answers 503 unavailable (storefront_state_busy) instead of queueing", async () => {
    const gate: { release?: () => void } = {}
    const hold = new Promise<void>((r) => { gate.release = r })
    const blocked = async () => { await hold; return tenant }
    const flights = Array.from({ length: STATE_MAX_CONCURRENT }, (_, i) => storefrontState(container(), [`sc_${i}`], blocked, url, { stamp: false }))
    await expect(storefrontState(container(), ["sc_over"], blocked, url, { stamp: false })).rejects.toMatchObject({ code: "unavailable", details: { reason: "storefront_state_busy" } })
    // A request for a storefront already being computed still shares it (no extra work).
    const shared = storefrontState(container(), ["sc_0"], blocked, url, { stamp: false })
    gate.release!()
    await Promise.all([...flights, shared])
    // Capacity is back once they finish.
    expect((await read()).state).toBe("live")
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

describe("storefront state: live_version is keyed (HMAC), not a plain hash of its inputs", () => {
  const crypto = require("crypto")
  const parts = (over: Partial<{ state: string; v: string; at: string; ct: string; reason: string; vs: string; ts: string }> = {}) => {
    const p = { state: "live", v: "3", at: "", ct: "true", reason: "verified", vs: "verified", ts: "active", ...over }
    return [p.state, p.v, p.at, p.ct, p.reason, p.vs, p.ts]
  }
  const plain = (p: string[]) => ["sha256", "sha1", "md5"].flatMap((a) => [16, 32, 64].map((n) => crypto.createHash(a).update(p.join(";")).digest("hex").slice(0, n)))
  it("is not any plain truncated hash of the live parts, so lock reason and verification status cannot be recovered offline", async () => {
    const live = (await read(tenant, false)).live_version
    // Every candidate (reason x verification status x lock) hashed without the secret: none equals the published value.
    const reasons = ["verified", "verification_suspended", "verification_revoked", "licence_expired", "business_not_verified", "test_business", "enforcement_off", "existing_business_transition", "licence_grace_period"]
    const statuses = ["verified", "suspended", "revoked", "expired", "not_started", "expiring_soon", "rejected", "draft"]
    for (const reason of reasons) for (const vs of statuses) for (const ct of ["true", "false"]) {
      expect(plain(parts({ reason, vs, ct }))).not.toContain(live)
    }
  })
  it("depends on the server secret and on the domain-separation label", async () => {
    const { liveVersionOf, liveVersionKey, LIVE_VERSION_LABEL } = require("../storefront-state")
    const p = parts()
    const a = liveVersionOf(p, { JWT_SECRET: "secret-one" })
    expect(liveVersionOf(p, { JWT_SECRET: "secret-two" })).not.toBe(a)
    expect(liveVersionOf(p, { JWT_SECRET: "secret-one" })).toBe(a)
    expect(liveVersionOf(p, { APP_JWT_SECRET: "app-secret", JWT_SECRET: "secret-one" })).not.toBe(a)
    // The key is derived with a label: the raw secret is never the HMAC key itself.
    const direct = crypto.createHmac("sha256", "secret-one").update(p.join(";")).digest("hex").slice(0, 32)
    expect(direct).not.toBe(a)
    expect(liveVersionKey({ JWT_SECRET: "secret-one" }).equals(crypto.createHmac("sha256", "secret-one").update(LIVE_VERSION_LABEL).digest())).toBe(true)
  })
  it("fails closed in production without a configured secret", () => {
    const { liveVersionOf } = require("../storefront-state")
    expect(() => liveVersionOf(parts(), { NODE_ENV: "production" })).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "storefront_state_unconfigured" }) }))
    expect(() => liveVersionOf(parts(), { NODE_ENV: "production", JWT_SECRET: "x" })).not.toThrow()
  })
})

describe("GET /store/sedra/storefront-state (route)", () => {
  const { GET } = require("../../../api/store/foulad/storefront-state/route")
  const { GET: ALIAS } = require("../../../api/store/sedra/storefront-state/route")
  const call = async (query: any, status = "active", handler = GET) => {
    const headers: Record<string, string> = {}
    const out: any = { code: 200 }
    const raw = async (sql: string) => (/^set local/.test(sql) ? { rows: [] } : { rows: [row] })
    const req: any = {
      query, publishable_key_context: { sales_channel_ids: ["sc_1"] },
      scope: { resolve: (k: string) => k === "foulad_website" ? { listWebsites: async () => [site], listDomains: async () => [] } : { retrieveTenant: async () => ({ id: "ten_1", status, updated_at: new Date(1) }), raw, transaction: async (fn: any) => fn({ raw }) } },
    }
    const res: any = { setHeader: (k: string, v: string) => { headers[k] = v }, status: (n: number) => { out.code = n; return res }, json: (b: any) => { out.body = b; return res } }
    await handler(req, res)
    return { ...out, headers }
  }

  it("answers the live state, never cacheable; ?stamp=0 leaves cache_version out; the sedra alias is the same handler", async () => {
    const full = await call({})
    expect(full.headers["Cache-Control"]).toBe("no-store")
    expect(full.body.state).toMatchObject({ state: "live" })
    // Public body: nothing about the commercial lock, verification or the business status.
    expect(JSON.stringify(full.body)).not.toMatch(/can_transact|reason|verification|suspended|licence/)
    expect(Object.keys(full.body.state).sort()).toEqual(["cache_version", "live_version", "state"])
    expect(full.body.state.live_version).toMatch(/^[0-9a-f]{32}$/)
    const live = await call({ stamp: "0" })
    expect(live.body.state.cache_version).toBeNull()
    expect(live.body.state.live_version).toBe(full.body.state.live_version)
    expect(ALIAS).toBe(GET)
  })

  it("a suspended business is 403 and an unpublished site is reported, not hidden", async () => {
    expect((await call({}, "suspended")).code).toBe(403)
    site = { ...site, unpublished_at: new Date(1_700_000_500_000) }
    expect((await call({ stamp: "0" })).body.state.state).toBe("unpublished")
  })
})
