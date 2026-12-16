/** Storefront cache version: changes with any stamped input, stable otherwise, memoised, null when it cannot be computed. */
import crypto from "crypto"
import { storefrontCacheVersion, withExtras, resetStampMemo, tenantRateLimit, STAMP_COLUMNS, STAMP_SQL, STAMP_TTL_MS, STAMP_MEMO_MAX, STAMP_MAX_CONCURRENT, STAMP_STATEMENT_TIMEOUT_MS, TENANT_RATE_LIMIT, TENANT_KEY_LIMIT } from "../storefront-cache-version"

let catIds = ["pcat_1"]
jest.mock("../scope", () => ({ tenantCategoryIds: async () => catIds }))

const base = () => Object.fromEntries(STAMP_COLUMNS.map((k, i) => [k, k.startsWith("n_") || k.endsWith("_h") ? String(i + 1) : new Date(1_700_000_000_000 + i * 1000)]))

function container(row: Record<string, any>, opts: { site?: any; fail?: boolean; delay?: number; timeout?: boolean } = {}) {
  const calls: any[] = []
  const settings: string[] = []
  const raw = async (sql: string, bindings?: any[]) => {
    if (/^set local/.test(sql)) { settings.push(sql); return { rows: [] } }
    calls.push({ sql, bindings })
    if (opts.delay) await new Promise((r) => setTimeout(r, opts.delay))
    if (opts.timeout) throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" })
    if (opts.fail) throw new Error("db down")
    return { rows: [row] }
  }
  return {
    calls,
    settings,
    resolve: (key: string) => {
      if (key === "foulad_website") return { listWebsites: async () => (opts.site === null ? [] : [opts.site ?? { published_version: 3, published_at: new Date(1_700_000_000_000), updated_at: new Date(1_700_000_100_000) }]) }
      return { raw, transaction: async (fn: any) => fn({ raw }) }
    },
  }
}
const tenant = { id: "ten_1", updated_at: new Date(1_700_000_000_000) }
let n = 0
// A fresh business id per case keeps cases independent of the memo unless a case tests the memo itself.
const t = () => ({ ...tenant, id: `ten_${++n}` })

beforeEach(() => { resetStampMemo(); catIds = ["pcat_1"] })
afterEach(() => jest.restoreAllMocks())

describe("storefront cache version", () => {
  it("is stable for the same state and scoped to the storefront's sales channels", async () => {
    const c1 = container(base())
    const v1 = await storefrontCacheVersion(c1, tenant, ["sc_1"])
    expect(v1).toMatch(/^[0-9a-f]{16}$/)
    resetStampMemo()
    expect(await storefrontCacheVersion(container(base()), tenant, ["sc_1"])).toBe(v1)
    expect(c1.calls[0].bindings).toEqual([["sc_1"], ["pcat_1"], ["pcat_1"]])
  })

  it.each(STAMP_COLUMNS)("changes when %s changes", async (k) => {
    const v1 = await storefrontCacheVersion(container(base()), tenant, ["sc_1"])
    resetStampMemo()
    const row = base()
    row[k] = row[k] instanceof Date ? new Date((row[k] as Date).getTime() + 1) : String(Number(row[k]) + 1)
    expect(await storefrontCacheVersion(container(row), tenant, ["sc_1"])).not.toBe(v1)
  })

  it("changes with the business record, the published website and the set of categories", async () => {
    const v1 = await storefrontCacheVersion(container(base()), tenant, ["sc_1"])
    expect(await storefrontCacheVersion(container(base()), { ...tenant, updated_at: new Date(1_700_000_000_001) }, ["sc_1"])).not.toBe(v1)
    resetStampMemo()
    expect(await storefrontCacheVersion(container(base(), { site: { published_version: 4, published_at: new Date(1_700_000_000_000), updated_at: new Date(1_700_000_100_000) } }), tenant, ["sc_1"])).not.toBe(v1)
    resetStampMemo()
    catIds = ["pcat_1", "pcat_2"]
    expect(await storefrontCacheVersion(container(base()), tenant, ["sc_1"])).not.toBe(v1)
  })

  it("the public website URL (primary domain) is folded in by the route", () => {
    expect(withExtras("abc", ["https://sedra.one/shop"])).not.toBe(withExtras("abc", ["https://shop.example"]))
    expect(withExtras(null, ["https://x"])).toBeNull()
  })

  it("only published products count, and reservations are not part of the stamp", () => {
    expect(STAMP_SQL).toMatch(/p\.status = 'published'/)
    expect(STAMP_SQL).not.toMatch(/reserved_quantity/)
    expect(STAMP_SQL).toMatch(/stocked_quantity/)
  })

  it("is memoised per business for a few seconds, with one computation for concurrent requests", async () => {
    const c = container(base(), { delay: 20 })
    const b = t()
    const [a1, a2, a3] = await Promise.all([storefrontCacheVersion(c, b, ["sc_1"]), storefrontCacheVersion(c, b, ["sc_1"]), storefrontCacheVersion(c, b, ["sc_1"])])
    expect(c.calls).toHaveLength(1)
    expect(a1).toBe(a2); expect(a2).toBe(a3)
    await storefrontCacheVersion(c, b, ["sc_1"])
    expect(c.calls).toHaveLength(1)
    // A different business or sales-channel set is computed separately.
    await storefrontCacheVersion(c, t(), ["sc_1"])
    await storefrontCacheVersion(c, b, ["sc_2"])
    expect(c.calls).toHaveLength(3)
    // After the memo window it is computed again.
    const now = Date.now()
    jest.spyOn(Date, "now").mockReturnValue(now + STAMP_TTL_MS + 1)
    await storefrontCacheVersion(c, b, ["sc_1"])
    expect(c.calls).toHaveLength(4)
  })

  it("is null when it cannot be computed (the storefront then does not cache HTML)", async () => {
    expect(await storefrontCacheVersion(container(base(), { fail: true }), t(), ["sc_1"])).toBeNull()
  })

  it("runs with a statement timeout inside a transaction, and a timeout gives null", async () => {
    const c = container(base(), { timeout: true })
    expect(await storefrontCacheVersion(c, t(), ["sc_1"])).toBeNull()
    expect(c.settings).toEqual([`set local statement_timeout = ${STAMP_STATEMENT_TIMEOUT_MS}`])
    expect(STAMP_STATEMENT_TIMEOUT_MS).toBeLessThanOrEqual(2000)
  })

  it(`computes at most ${STAMP_MAX_CONCURRENT} stamps at a time per process; beyond that the previous value or null`, async () => {
    const slow = container(base(), { delay: 30 })
    const b = t()
    const first = await storefrontCacheVersion(container(base()), b, ["sc_1"])
    const now = Date.now()
    jest.spyOn(Date, "now").mockReturnValue(now + STAMP_TTL_MS + 1) // b's memo has expired
    const busy = [storefrontCacheVersion(slow, t(), ["sc_1"]), storefrontCacheVersion(slow, t(), ["sc_1"])]
    // Both slots taken: b gets its previous value, a never-seen business gets null; neither starts a query.
    expect(await storefrontCacheVersion(slow, b, ["sc_1"])).toBe(first)
    expect(await storefrontCacheVersion(slow, t(), ["sc_1"])).toBeNull()
    await Promise.all(busy)
    expect(slow.calls).toHaveLength(2) // only the two that held a slot ran a query
    // A slot is free again.
    expect(await storefrontCacheVersion(slow, b, ["sc_1"])).toBe(first)
    expect(slow.calls).toHaveLength(3)
  })

  it("evicts the least recently used entry, not the whole memo, when full", async () => {
    const c = container(base())
    const keep = t()
    await storefrontCacheVersion(c, keep, ["sc_1"])
    for (let i = 0; i < STAMP_MEMO_MAX - 1; i++) await storefrontCacheVersion(c, t(), ["sc_1"])
    await storefrontCacheVersion(c, keep, ["sc_1"]) // a hit: now the most recently used
    const before = c.calls.length
    await storefrontCacheVersion(c, t(), ["sc_1"]) // one over the limit: evicts the oldest other entry
    await storefrontCacheVersion(c, keep, ["sc_1"])
    expect(c.calls.length).toBe(before + 1) // `keep` was still memoised
  })

  it("every subquery reads live rows only, so Medusa's partial foreign-key indexes apply", () => {
    for (const a of ["psc", "pv", "pvps", "x", "pvii", "il", "i", "pvpi", "ppo", "pov", "p", "pc"]) {
      expect(STAMP_SQL).toMatch(new RegExp(`\\b${a}\\.deleted_at is null`))
    }
    expect(STAMP_SQL).not.toMatch(/coalesce\([a-z]+\.deleted_at/)
    expect(STAMP_SQL).toMatch(/product_variant_product_image/)
  })

  describe("limits of GET /store/sedra/tenant", () => {
    const SECRET = "x".repeat(32)
    const env = { SEDRA_STOREFRONT_IP_SECRET: SECRET }
    const signed = (ip: string, secret = SECRET, now = Date.now(), pk = "pk_a") => {
      const ts = String(Math.floor(now / 1000))
      const sig = crypto.createHmac("sha256", secret).update(`storefront:${ip}.${ts}`).digest("base64url")
      return { headers: { "x-publishable-api-key": pk, "x-sedra-client-ip": ip, "x-sedra-client-ip-ts": ts, "x-sedra-client-ip-sig": sig, "x-forwarded-for": "198.51.100.9" } }
    }
    // What a Worker without the secret sends: only the platform proxy's x-forwarded-for entry, the Worker's egress address.
    const unsigned = (pk = "pk_a") => ({ headers: { "x-publishable-api-key": pk, "x-forwarded-for": "198.51.100.9" } })
    const counting = () => {
      const keys: string[] = []
      const buckets = new Map<string, number>()
      const limiter = (key: string, limit: number) => { keys.push(key); const n = (buckets.get(key) ?? 0) + 1; buckets.set(key, n); return n > limit ? { allowed: false, remaining: 0, retryAfterMs: 30_000 } : { allowed: true, remaining: limit - n } }
      return { keys, limiter: limiter as any }
    }

    it("N shoppers behind one NAT address at checkout (live tenant reads, signed with the same IP) are never 429: no per-IP count without the stamp", () => {
      const { keys, limiter } = counting()
      for (let i = 0; i < TENANT_RATE_LIMIT * 20; i++) expect(tenantRateLimit(signed("203.0.113.7"), env, limiter)).toBeNull()
      expect(keys.some((k) => k.startsWith("store-tenant:"))).toBe(false)
      // Same with the real limiter (not an injected one): 1200 reads from one signed address.
      for (let i = 0; i < TENANT_RATE_LIMIT * 20; i++) expect(tenantRateLimit(signed("203.0.113.7", SECRET, Date.now(), "pk_nat_real"), env)).toBeNull()
    })

    it(`keeps a high per-publishable-key ceiling for abuse (${TENANT_KEY_LIMIT} a minute), independent of the shopper address`, () => {
      const { limiter } = counting()
      for (let i = 0; i < TENANT_KEY_LIMIT; i++) expect(tenantRateLimit(unsigned(), env, limiter)).toBeNull()
      expect(tenantRateLimit(unsigned(), env, limiter)).toEqual({ retryAfterS: 30 })
      // A signed Worker read is not counted by the ceiling: an unsigned flood (anyone with the public key) never 429s it.
      expect(tenantRateLimit(signed("203.0.113.9"), env, limiter)).toBeNull()
      // Another business's key has its own bucket.
      expect(tenantRateLimit(unsigned("pk_b"), env, limiter)).toBeNull()
    })

    it("an unsigned flood over the ceiling gets 429 while signed Worker reads of the same key keep passing and are not counted", () => {
      const { keys, limiter } = counting()
      for (let i = 0; i < TENANT_KEY_LIMIT + 50; i++) tenantRateLimit(unsigned("pk_flood"), env, limiter)
      expect(tenantRateLimit(unsigned("pk_flood"), env, limiter)).toEqual({ retryAfterS: 30 })
      const before = keys.length
      for (let i = 0; i < 100; i++) expect(tenantRateLimit(signed("203.0.113.5", SECRET, Date.now(), "pk_flood"), env, limiter)).toBeNull()
      expect(keys.length).toBe(before)
      // Same with the real limiter, and a forged signature (wrong secret) is unsigned: counted and limited.
      for (let i = 0; i < TENANT_KEY_LIMIT; i++) tenantRateLimit(unsigned("pk_real_flood"), env)
      expect(tenantRateLimit(unsigned("pk_real_flood"), env)).not.toBeNull()
      expect(tenantRateLimit(signed("203.0.113.5", SECRET, Date.now(), "pk_real_flood"), env)).toBeNull()
      expect(tenantRateLimit(signed("203.0.113.5", "x".repeat(40), Date.now(), "pk_real_flood"), env)).not.toBeNull()
    })

    it("a stamp read enforces nothing per IP without the secret on Core, whatever the traffic", () => {
      const { keys, limiter } = counting()
      for (let i = 0; i < 200; i++) expect(tenantRateLimit(signed("203.0.113.7"), {}, limiter, { stamp: true })).toBeNull()
      for (let i = 0; i < 200; i++) expect(tenantRateLimit(signed("203.0.113.7"), { SEDRA_STOREFRONT_IP_SECRET: "short" }, limiter, { stamp: true })).toBeNull()
      expect(keys.some((k) => k.startsWith("store-tenant:"))).toBe(false)
    })

    it("with the secret set, unsigned stamp reads (all shoppers on the Worker's egress address) are never limited per IP", () => {
      const { keys, limiter } = counting()
      for (let i = 0; i < 500; i++) expect(tenantRateLimit(unsigned(), env, limiter, { stamp: true })).toBeNull()
      // A signature made with another secret, a stale one and a malformed one are unsigned too.
      expect(tenantRateLimit(signed("203.0.113.7", "y".repeat(32)), env, limiter, { stamp: true })).toBeNull()
      expect(tenantRateLimit(signed("203.0.113.7", SECRET, Date.now() - 120_000), env, limiter, { stamp: true })).toBeNull()
      expect(tenantRateLimit({ headers: {} }, env, limiter, { stamp: true })).toBeNull()
      expect(keys.some((k) => k.startsWith("store-tenant:"))).toBe(false)
    })

    it(`counts signed STAMP reads per shopper IP: ${TENANT_RATE_LIMIT} a minute, each IP its own bucket`, () => {
      const { keys, limiter } = counting()
      for (let i = 0; i < TENANT_RATE_LIMIT; i++) expect(tenantRateLimit(signed("203.0.113.7"), env, limiter, { stamp: true })).toBeNull()
      expect(tenantRateLimit(signed("203.0.113.7"), env, limiter, { stamp: true })).toEqual({ retryAfterS: 30 })
      // Another shopper (another signed IP) is unaffected.
      expect(tenantRateLimit(signed("203.0.113.8"), env, limiter, { stamp: true })).toBeNull()
      expect(keys).toContain("store-tenant:203.0.113.7")
    })
  })
})
