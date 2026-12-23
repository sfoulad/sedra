import { capacityOf, customHostnameLimit, isApex, isPlatformHost, isServable, registrableDomain, wwwOf } from "../custom-domain-policy"
import { classifyNameServers, buildInstructions, detectDnsProvider } from "../domain-instructions"
import { domainSummary, domainView, errorsFromEdge, servingOf, stepOf, translateError } from "../domain-status"

jest.mock("../business-modules", () => ({ entitlementsOf: jest.fn(async () => ({ features: { custom_domains: true } })), activeModules: jest.fn() }))
import { entitlementsOf } from "../business-modules"
import { resetCapacityWarning } from "../edge"
import { addDomain, checkDomain, customHostnameCapacity, instructionsFor, removeDomain, setPrimary, syncCustomDomains } from "../website"
import { WEBSITE_MODULE } from "../../../modules/website"

/* ------------------------------------------------------------------ fakes (no live Cloudflare or DNS calls) */

const ZONE = "zone_test"
type Row = Record<string, any>

/** In-memory website service for the domain table: unique hostname, plain filters, $ne, arrays and $or. */
function fakeService(seed: Row[] = []) {
  const rows: Row[] = seed.map((r, i) => ({ id: `dom_${i + 1}`, is_primary: false, dns_status: null, ssl_status: null, provider_ref: null, verified_at: null, created_at: new Date(), ...r }))
  let n = rows.length
  const match = (r: Row, f: Row): boolean => Object.entries(f).every(([k, v]) => {
    if (k === "$or") return (v as Row[]).some((x) => match(r, x))
    if (v && typeof v === "object" && !Array.isArray(v) && "$ne" in v) return r[k] !== (v as any).$ne
    if (Array.isArray(v)) return v.includes(r[k])
    return r[k] === v
  })
  return {
    rows,
    listDomains: jest.fn(async (f: Row = {}, o: Row = {}) => rows.filter((r) => match(r, f)).slice(0, o.take ?? 1000).map((r) => ({ ...r }))),
    createDomains: jest.fn(async (x: Row) => {
      if (rows.some((r) => r.hostname === x.hostname)) throw new Error("duplicate key value violates unique constraint")
      const r = { id: `dom_${++n}`, is_primary: false, dns_status: null, ssl_status: null, provider_ref: null, verified_at: null, created_at: new Date(), ...x }
      rows.push(r); return { ...r }
    }),
    updateDomains: jest.fn(async (x: Row | Row[]) => {
      const out = (Array.isArray(x) ? x : [x]).map((u) => { const r = rows.find((q) => q.id === u.id)!; Object.assign(r, u); return { ...r } })
      return Array.isArray(x) ? out : out[0]
    }),
  }
}
/** Stand-in for the compare-and-set UPDATE of casDomain: applies the SET list only when id, tenant, token and status still match. */
function fakePg(svc: any) {
  return {
    raw: jest.fn(async (sql: string, b: any[]) => {
      const [, setPart] = sql.match(/SET (.*) WHERE/)!
      const cols = [...setPart.matchAll(/(\w+) = /g)].map((m) => m[1])
      const vals = b.slice(0, cols.length)
      const [id, tenant, token, ...from] = b.slice(cols.length)
      const r = svc.rows.find((x: Row) => x.id === id && x.tenant_id === tenant && (x.verification_token ?? null) === (token ?? null) && from.includes(x.status))
      if (!r) return { rows: [] }
      cols.forEach((k, i) => {
        if (k === "verified_at") { if (!r.verified_at) r.verified_at = vals[i]; return }
        r[k] = k === "dns_status" && typeof vals[i] === "string" ? JSON.parse(vals[i]) : vals[i]
      })
      return { rows: [{ id }] }
    }),
  }
}
const containerOf = (svc: any, warn = jest.fn()) => {
  const pg = fakePg(svc)
  return { resolve: (k: string) => (k === WEBSITE_MODULE ? svc : k === "logger" ? { warn } : k === "__pg_connection__" ? pg : (() => { throw new Error(`unexpected resolve ${k}`) })()) }
}

/** Cloudflare for SaaS and DoH stub. `hostnames` is Cloudflare's own table of custom hostnames. */
function fakeNetwork(opts: { txt?: Record<string, string[]>; ns?: Record<string, string[]>; cfTotal?: number } = {}) {
  const hostnames: Row[] = []
  const routes: Row[] = []
  const calls: string[] = []
  let seq = 0
  const reply = (result: any, info?: any, status = 200) => new Response(JSON.stringify({ success: status < 400, result, result_info: info, errors: status < 400 ? [] : [{ code: 1551, message: "not found" }] }), { status })
  const orig = globalThis.fetch
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    const method = init.method ?? "GET"
    if (u.hostname === "cloudflare-dns.com") {
      const name = u.searchParams.get("name")!, type = u.searchParams.get("type")!
      const data = type === "TXT" ? opts.txt?.[name] : opts.ns?.[name]
      return new Response(JSON.stringify({ Answer: (data ?? []).map((d) => ({ type: type === "TXT" ? 16 : 2, data: d })) }))
    }
    expect(u.hostname).toBe("api.cloudflare.com")
    expect(init.headers.authorization).toBe("Bearer test-token")
    const path = u.pathname.replace(`/client/v4/zones/${ZONE}`, "")
    calls.push(`${method} ${path}${u.search}`)
    if (path === "/custom_hostnames" && method === "GET") {
      const h = u.searchParams.get("hostname")
      const list = h ? hostnames.filter((x) => x.hostname === h) : hostnames
      return reply(list, { total_count: opts.cfTotal ?? hostnames.length, page: 1, per_page: 5 })
    }
    if (path === "/custom_hostnames" && method === "POST") {
      const b = JSON.parse(init.body)
      const ch = { id: `ch_${++seq}`, hostname: b.hostname, status: "pending", ssl: { status: "initializing", validation_errors: [] }, ownership_verification: { type: "txt", name: `_cf-custom-hostname.${b.hostname}`, value: "uuid-1" }, verification_errors: [] }
      hostnames.push(ch); return reply(ch)
    }
    const m = /^\/custom_hostnames\/(.+)$/.exec(path)
    if (m) {
      const ch = hostnames.find((x) => x.id === m[1])
      if (!ch) return reply(null, undefined, 404)
      if (method === "DELETE") { hostnames.splice(hostnames.indexOf(ch), 1); return reply({ id: ch.id }) }
      return reply(ch)
    }
    if (path === "/workers/routes" && method === "GET") return reply(routes)
    if (path === "/workers/routes" && method === "POST") { const r = { id: `rt_${++seq}`, ...JSON.parse(init.body) }; routes.push(r); return reply(r) }
    const rm = /^\/workers\/routes\/(.+)$/.exec(path)
    if (rm && method === "DELETE") { const i = routes.findIndex((x) => x.id === rm[1]); if (i >= 0) routes.splice(i, 1); return reply({ id: rm[1] }) }
    throw new Error(`unexpected Cloudflare call ${method} ${path}`)
  }) as any
  return { hostnames, routes, calls, restore: () => { globalThis.fetch = orig } }
}

const ENV = { ...process.env }
let net: ReturnType<typeof fakeNetwork>
beforeEach(() => {
  resetCapacityWarning()
  process.env.CLOUDFLARE_SAAS_ZONE_ID = ZONE
  process.env.CLOUDFLARE_SAAS_API_TOKEN = "test-token"
  delete process.env.SEDRA_CUSTOM_HOSTNAME_LIMIT
  ;(entitlementsOf as jest.Mock).mockResolvedValue({ features: { custom_domains: true } })
})
afterEach(() => { net?.restore(); process.env = { ...ENV } })
const verifiedTxt = (host: string, token: string) => ({ [`_sedra-verify.${host}`]: [`sedra-verify=${token}`] })

/* ------------------------------------------------------------------ policy */

describe("platform hosts, apex and serving rules", () => {
  it("rejects sedra.one, its subdomains and other platform hosts", () => {
    for (const h of ["sedra.one", "www.sedra.one", "shop.sedra.one", "a.b.sedra.one", "sites.sedra.one", "x.workers.dev", "x.up.railway.app", "SEDRA.ONE."]) expect(isPlatformHost(h)).toBe(true)
    for (const h of ["www.shop.com", "notsedra.one", "sedra.one.evil.com", "mysedra.one"]) expect(isPlatformHost(h)).toBe(false)
    expect(isPlatformHost("www.regional.example", { SEDRA_PLATFORM_ROOTS: "regional.example" })).toBe(true)
  })
  it("finds the apex and the www default, including country second-level domains", () => {
    expect(isApex("shop.com")).toBe(true); expect(isApex("www.shop.com")).toBe(false)
    expect(registrableDomain("a.b.shop.co.uk")).toBe("shop.co.uk"); expect(registrableDomain("www.shop.com.bh")).toBe("shop.com.bh")
    expect(isApex("shop.com.bh")).toBe(true)
    expect(wwwOf("shop.com")).toBe("www.shop.com"); expect(wwwOf("blog.shop.com")).toBe("www.shop.com")
  })
  it("serves a custom domain only when active; legacy Sedra subdomain rows keep working", () => {
    for (const status of ["pending_verification", "verified", "provisioning", "failed", "removed"]) expect(isServable({ kind: "custom", status })).toBe(false)
    expect(isServable({ kind: "custom", status: "active" })).toBe(true)
    expect(isServable({ kind: "sedra_subdomain", status: "verified" })).toBe(true)
    expect(isServable({ kind: "sedra_subdomain", status: "removed" })).toBe(false)
    expect(isServable(null)).toBe(false)
  })
})

describe("capacity rule", () => {
  it("warns at 80, is full at 100, and the larger of Cloudflare and database counts decides", () => {
    expect(capacityOf(10, 12).state).toBe("ok")
    expect(capacityOf(79, 79).state).toBe("ok")
    expect(capacityOf(10, 80).state).toBe("warning")
    expect(capacityOf(85, null).state).toBe("warning")
    expect(capacityOf(10, 100)).toMatchObject({ state: "full", in_use: 100, cloudflare_count: 100, database_count: 10 })
    expect(capacityOf(100, 3).state).toBe("full")
  })
  it("never raises the limit above the 100 included hostnames; the environment can only lower it", () => {
    expect(customHostnameLimit({})).toBe(100)
    expect(customHostnameLimit({ SEDRA_CUSTOM_HOSTNAME_LIMIT: "500" })).toBe(100)
    expect(customHostnameLimit({ SEDRA_CUSTOM_HOSTNAME_LIMIT: "50" })).toBe(50)
    expect(customHostnameLimit({ SEDRA_CUSTOM_HOSTNAME_LIMIT: "abc" })).toBe(100)
  })
})

/* ------------------------------------------------------------------ errors and steps */

describe("merchant-readable errors and steps", () => {
  it("translates Cloudflare messages into English and Arabic and keeps the original as detail", () => {
    const e = translateError("custom hostname does not CNAME to this zone.")
    expect(e.code).toBe("cname_missing"); expect(e.en).toMatch(/CNAME/); expect(e.ar).toMatch(/CNAME/); expect(e.detail).toMatch(/does not CNAME/)
    expect(/[؀-ۿ]/.test(e.ar)).toBe(true)
    expect(translateError("CAA record blocks issuance").code).toBe("caa_blocks")
    const unknown = translateError("some new thing")
    expect(unknown.code).toBe("cloudflare_validation"); expect(unknown.en.length).toBeGreaterThan(10); expect(unknown.ar.length).toBeGreaterThan(10)
  })
  it("reports timed out certificates and de-duplicates", () => {
    const errs = errorsFromEdge({ hostname_status: "pending", ssl_status: "validation_timed_out", verification_errors: ["does not CNAME", "does not CNAME"], ssl_errors: [] })
    expect(errs.map((e) => e.code)).toEqual(["cname_missing", "validation_timed_out"])
  })
  it("maps rows to dns_required, verifying, ssl_pending, active and error", () => {
    expect(stepOf({ status: "pending_verification" })).toBe("dns_required")
    expect(stepOf({ status: "pending_verification", dns_status: { expired: true } })).toBe("error")
    expect(stepOf({ status: "verified" })).toBe("verifying")
    expect(stepOf({ status: "provisioning", dns_status: { cf: { hostname_status: "pending", ssl_status: "initializing" } } })).toBe("verifying")
    expect(stepOf({ status: "provisioning", dns_status: { cf: { hostname_status: "active", ssl_status: "pending_validation" } } })).toBe("ssl_pending")
    expect(stepOf({ status: "provisioning", dns_status: { errors: [{ code: "blocked" }] } })).toBe("error")
    expect(stepOf({ status: "failed" })).toBe("error")
    expect(stepOf({ status: "active" })).toBe("active")
  })
  it("domainView never exposes the verification token and carries a bilingual step message", () => {
    const v = domainView({ id: "d", status: "verified", verification_token: "secret" })
    expect(v.verification_token).toBeUndefined(); expect(v.step).toBe("verifying"); expect(v.step_message.en).toBeTruthy(); expect(v.step_message.ar).toBeTruthy()
    expect(domainView({ status: "active", dns_status: { errors: [{ code: "x" }] } }).errors).toEqual([])
  })
})

/* ------------------------------------------------------------------ DNS instructions */

describe("DNS instructions", () => {
  it("detects the DNS provider from name servers", () => {
    expect(classifyNameServers(["anna.ns.cloudflare.com.", "bob.ns.cloudflare.com."])).toBe("cloudflare")
    expect(classifyNameServers(["ns01.domaincontrol.com"])).toBe("godaddy")
    expect(classifyNameServers(["dns1.registrar-servers.com"])).toBe("namecheap")
    expect(classifyNameServers(["ns-cloud-a1.googledomains.com"])).toBe("google_squarespace")
    expect(classifyNameServers(["ns1.squarespacedns.com"])).toBe("google_squarespace")
    expect(classifyNameServers(["ns1.example-dns.net"])).toBe("generic")
  })
  it("detects through DoH and falls back to generic when it fails", async () => {
    const doh = jest.fn(async (name: string) => (name === "shop.com" ? ["ns01.domaincontrol.com"] : []))
    expect(await detectDnsProvider("www.shop.com", doh)).toMatchObject({ provider: "godaddy", detected: true })
    expect(await detectDnsProvider("www.shop.com", async () => { throw new Error("offline") })).toMatchObject({ provider: "generic", detected: false })
  })
  const d = (over: Row = {}) => ({ kind: "custom", hostname: "www.shop.com", status: "pending_verification", verification_token: "tok", ...over })
  it("default: www CNAME to sites.sedra.one plus the ownership TXT, with EN and AR steps", () => {
    const i = buildInstructions(d(), { id: "generic", detected: false })
    expect(i.records[0]).toMatchObject({ type: "CNAME", name: "www.shop.com", value: "sites.sedra.one" })
    expect(i.records[1]).toMatchObject({ type: "TXT", name: "_sedra-verify.www.shop.com", value: "sedra-verify=tok" })
    expect(i.steps.en.length).toBeGreaterThan(2); expect(i.steps.ar.length).toBe(i.steps.en.length)
    expect(i.root_domain).toMatchObject({ domain: "shop.com", www_hostname: "www.shop.com", action: "redirect_to_www" })
  })
  it("includes the ownership and certificate TXT records Cloudflare returned, until the domain is active", () => {
    const cf = { ownership_verification: { name: "_cf-custom-hostname.www.shop.com", value: "uuid" }, validation_records: [{ txt_name: "_acme-challenge.www.shop.com", txt_value: "abc" }] }
    const i = buildInstructions(d({ status: "provisioning", dns_status: { cf } }))
    expect(i.records.map((r) => r.name)).toEqual(expect.arrayContaining(["_cf-custom-hostname.www.shop.com", "_acme-challenge.www.shop.com"]))
    expect(buildInstructions(d({ status: "active", dns_status: { cf } })).records.map((r) => r.name)).not.toContain("_cf-custom-hostname.www.shop.com")
  })
  it.each([
    ["cloudflare", /orange-to-orange/i, /flatten|Redirect Rule/i],
    ["godaddy", /GoDaddy/, /Forwarding/],
    ["namecheap", /Advanced DNS/, /URL Redirect|ALIAS/],
    ["google_squarespace", /Squarespace/, /forwarding/i],
    ["generic", /DNS/, /ALIAS, ANAME|redirect/i],
  ] as const)("%s has provider-specific records and root-domain steps in both languages", (p, recordsRe, rootRe) => {
    const i = buildInstructions(d(), { id: p, detected: true })
    expect(i.dns_provider).toMatchObject({ id: p, detected: true })
    expect(i.steps.en.join(" ")).toMatch(recordsRe)
    expect(i.root_domain!.steps.en.join(" ")).toMatch(rootRe)
    expect(i.root_domain!.steps.ar.length).toBeGreaterThan(0)
    expect(/[؀-ۿ]/.test(i.root_domain!.steps.ar.join(" "))).toBe(true)
  })
  it("a connected root domain gets ALIAS or flattening guidance", () => {
    const i = buildInstructions(d({ hostname: "shop.com" }), { id: "cloudflare", detected: true })
    expect(i.root_domain!.action).toBe("connect_apex"); expect(i.root_domain!.steps.en.join(" ")).toMatch(/flattens/)
    expect(i.records[0].type).toMatch(/flattened/)
  })
  it("legacy Sedra subdomain rows need no DNS", () => { expect(instructionsFor({ kind: "sedra_subdomain", hostname: "x.sedra.one" }).records).toEqual([]) })
})

/* ------------------------------------------------------------------ add, claim, verify, activate, release */

describe("adding a domain", () => {
  it("refuses sedra.one, its subdomains and platform hosts (no more merchant subdomains)", async () => {
    const svc = fakeService(); net = fakeNetwork()
    for (const h of ["sedra.one", "newshop.sedra.one", "www.sedra.one", "sites.sedra.one", "x.workers.dev"]) await expect(addDomain(containerOf(svc), "ten_a", h)).rejects.toMatchObject({ details: { reason: "platform_host" } })
    expect(svc.createDomains).not.toHaveBeenCalled(); expect(net.calls).toEqual([])
  })
  it("needs the custom_domains plan feature", async () => {
    ;(entitlementsOf as jest.Mock).mockResolvedValue({ features: { custom_domains: false } })
    const svc = fakeService(); net = fakeNetwork()
    await expect(addDomain(containerOf(svc), "ten_a", "www.shop.com")).rejects.toMatchObject({ details: { feature: "custom_domains" } })
    expect(svc.createDomains).not.toHaveBeenCalled()
  })
  it("connects www by default for a root domain and the root only when asked", async () => {
    const svc = fakeService(); net = fakeNetwork()
    const w = await addDomain(containerOf(svc), "ten_a", "shop.com")
    expect(w.hostname).toBe("www.shop.com"); expect(w.requested_hostname).toBe("shop.com"); expect(w.status).toBe("pending_verification")
    const r = await addDomain(containerOf(svc), "ten_a", "shop.org", { connect_apex: true })
    expect(r.hostname).toBe("shop.org")
  })
  it("starts at dns_required and creates nothing at Cloudflare until ownership is proven", async () => {
    const svc = fakeService(); net = fakeNetwork()
    const d = await addDomain(containerOf(svc), "ten_a", "www.shop.com")
    expect(domainView(d).step).toBe("dns_required")
    expect(net.hostnames).toHaveLength(0)
  })
  it("proves ownership, creates the hostname, then waits for Cloudflare (verifying, ssl_pending) and activates only when both are active", async () => {
    const svc = fakeService(); net = fakeNetwork()
    const c = containerOf(svc)
    const d = await addDomain(c, "ten_a", "www.shop.com")
    net.restore(); net = fakeNetwork({ txt: verifiedTxt("www.shop.com", svc.rows[0].verification_token) })
    let r = await checkDomain(c, "ten_a", d.id)
    expect(r.domain.status).toBe("provisioning"); expect(domainView(r.domain).step).toBe("verifying")
    expect(net.hostnames).toHaveLength(1); expect(net.routes).toEqual([expect.objectContaining({ pattern: "www.shop.com/*", script: "sedra-sites" })])
    expect(r.instructions.records.map((x: any) => x.name)).toContain("_cf-custom-hostname.www.shop.com")
    // Cloudflare verified ownership; the certificate is still being issued.
    net.hostnames[0].status = "active"; net.hostnames[0].ssl.status = "pending_validation"
    r = await checkDomain(c, "ten_a", d.id)
    expect(r.domain.status).toBe("provisioning"); expect(domainView(r.domain).step).toBe("ssl_pending")
    // Hostname active but certificate not: never active.
    expect(svc.rows[0].status).not.toBe("active")
    net.hostnames[0].ssl.status = "active"
    r = await checkDomain(c, "ten_a", d.id)
    expect(r.domain.status).toBe("active"); expect(domainView(r.domain).step).toBe("active")
    expect(svc.rows[0].is_primary).toBe(true)
  })
  it("surfaces Cloudflare validation errors for the merchant in English and Arabic", async () => {
    const svc = fakeService(); net = fakeNetwork({})
    const c = containerOf(svc)
    const d = await addDomain(c, "ten_a", "www.shop.com")
    net.restore(); net = fakeNetwork({ txt: verifiedTxt("www.shop.com", svc.rows[0].verification_token) })
    await checkDomain(c, "ten_a", d.id)
    net.hostnames[0].verification_errors = ["custom hostname does not CNAME to this zone."]
    const r = await checkDomain(c, "ten_a", d.id)
    const v = domainView(r.domain)
    expect(v.errors[0]).toMatchObject({ code: "cname_missing" }); expect(v.errors[0].ar).toBeTruthy()
  })
})

describe("one business per hostname", () => {
  it("refuses a hostname another business already verified or connected", async () => {
    for (const status of ["verified", "provisioning", "active"]) {
      const svc = fakeService([{ tenant_id: "ten_a", hostname: "www.shop.com", kind: "custom", status, verification_token: "t" }]); net = fakeNetwork()
      await expect(addDomain(containerOf(svc), "ten_b", "www.shop.com")).rejects.toMatchObject({ details: { reason: "hostname_claimed" } })
      expect(svc.rows[0].tenant_id).toBe("ten_a")
    }
  })
  it("an unproven claim never blocks the real owner", async () => {
    const svc = fakeService([{ tenant_id: "ten_a", hostname: "www.shop.com", kind: "custom", status: "pending_verification", verification_token: "old" }]); net = fakeNetwork()
    const d = await addDomain(containerOf(svc), "ten_b", "www.shop.com")
    expect(d.tenant_id).toBe("ten_b"); expect(svc.rows).toHaveLength(1); expect(svc.rows[0].verification_token).not.toBe("old")
  })
  it("the unique hostname index decides a race: the loser gets a conflict", async () => {
    const svc = fakeService(); net = fakeNetwork()
    // The first listDomains (existence check) sees nothing, then another business creates the row before this create runs.
    const real = svc.createDomains.getMockImplementation()!
    svc.createDomains.mockImplementationOnce(async (x: Row) => { await real({ ...x, tenant_id: "ten_other", status: "verified" }); return real(x) })
    await expect(addDomain(containerOf(svc), "ten_b", "www.race.com")).rejects.toMatchObject({ details: { reason: "hostname_claimed" } })
  })
  it("a business adding its own hostname again gets the same row", async () => {
    const svc = fakeService(); net = fakeNetwork()
    const a = await addDomain(containerOf(svc), "ten_a", "www.shop.com"), b = await addDomain(containerOf(svc), "ten_a", "www.shop.com")
    expect(b.id).toBe(a.id); expect(svc.rows).toHaveLength(1)
  })
  it("releasing a domain deletes the Cloudflare hostname and route and frees the name", async () => {
    const svc = fakeService(); net = fakeNetwork()
    const c = containerOf(svc)
    const d = await addDomain(c, "ten_a", "www.shop.com")
    net.restore(); net = fakeNetwork({ txt: verifiedTxt("www.shop.com", svc.rows[0].verification_token) })
    await checkDomain(c, "ten_a", d.id)
    expect(net.hostnames).toHaveLength(1)
    await removeDomain(c, "ten_a", d.id)
    expect(net.hostnames).toHaveLength(0); expect(net.routes).toHaveLength(0)
    expect(svc.rows[0]).toMatchObject({ status: "removed", provider_ref: null, is_primary: false })
    await expect(addDomain(c, "ten_b", "www.shop.com")).resolves.toMatchObject({ tenant_id: "ten_b" })
  })
  it("ownership proof never lands on a claim another business took over while the job was checking DNS", async () => {
    const svc = fakeService([{ tenant_id: "ten_a", hostname: "www.shop.com", kind: "custom", status: "pending_verification", verification_token: "tok_a" }])
    net = fakeNetwork({ txt: verifiedTxt("www.shop.com", "tok_a") })
    const c = containerOf(svc)
    // Business B takes the unproven claim over between the job's DNS lookup and its write.
    const orig = globalThis.fetch
    globalThis.fetch = (async (input: any, init: any) => {
      const res = await orig(input, init)
      if (String(typeof input === "string" ? input : input.url).includes("_sedra-verify")) Object.assign(svc.rows[0], { tenant_id: "ten_b", verification_token: "tok_b" })
      return res
    }) as any
    await syncCustomDomains(c)
    expect(svc.rows[0]).toMatchObject({ tenant_id: "ten_b", status: "pending_verification", verification_token: "tok_b", verified_at: null })
    expect(net.hostnames).toHaveLength(0); expect(net.routes).toHaveLength(0)
  })
  it("a takeover loses to a claim that was verified after it was read", async () => {
    const svc = fakeService([{ tenant_id: "ten_a", hostname: "www.shop.com", kind: "custom", status: "pending_verification", verification_token: "tok_a" }]); net = fakeNetwork()
    const real = svc.listDomains.getMockImplementation()!
    svc.listDomains.mockImplementationOnce(async (f: Row, o: Row) => { const out = await real(f, o); svc.rows[0].status = "verified"; return out })
    await expect(addDomain(containerOf(svc), "ten_b", "www.shop.com")).rejects.toMatchObject({ details: { reason: "hostname_claimed" } })
    expect(svc.rows[0]).toMatchObject({ tenant_id: "ten_a", status: "verified", verification_token: "tok_a" })
  })
  it("removing a domain deletes only the sites Worker route, and legacy sedra.one rows never touch Cloudflare", async () => {
    const svc = fakeService([
      { tenant_id: "ten_a", hostname: "www.shop.com", kind: "custom", status: "active", provider_ref: "ch_1", verification_token: "t" },
      { tenant_id: "ten_a", hostname: "x.sedra.one", kind: "sedra_subdomain", status: "active", provider_ref: "dns:x.sedra.one", verification_token: "t" },
    ]); net = fakeNetwork()
    net.hostnames.push({ id: "ch_1", hostname: "www.shop.com", status: "active", ssl: { status: "active" } })
    net.routes.push({ id: "rt_platform", pattern: "www.shop.com/*", script: "sedra-platform" }, { id: "rt_sites", pattern: "www.shop.com/*", script: "sedra-sites" }, { id: "rt_x", pattern: "x.sedra.one/*", script: "sedra-storefront" })
    const c = containerOf(svc)
    await removeDomain(c, "ten_a", "dom_1")
    expect(net.routes.map((r) => r.id)).toEqual(["rt_platform", "rt_x"])
    net.calls.length = 0
    await removeDomain(c, "ten_a", "dom_2")
    expect(net.calls).toEqual([]); expect(net.routes.map((r) => r.id)).toEqual(["rt_platform", "rt_x"])
    expect(svc.rows[1].status).toBe("removed")
  })
  it("another business cannot check or remove a domain it does not own", async () => {
    const svc = fakeService([{ tenant_id: "ten_a", hostname: "www.shop.com", kind: "custom", status: "active", provider_ref: "ch_1", verification_token: "t" }]); net = fakeNetwork()
    await expect(checkDomain(containerOf(svc), "ten_b", "dom_1")).rejects.toMatchObject({ code: "not_found" })
    await expect(removeDomain(containerOf(svc), "ten_b", "dom_1")).rejects.toMatchObject({ code: "not_found" })
  })
})

/* ------------------------------------------------------------------ capacity at Cloudflare (G6) */

describe("custom hostname capacity", () => {
  const verifiedRow = (extra: Row = {}) => ({ tenant_id: "ten_a", hostname: "www.shop.com", kind: "custom", status: "verified", verification_token: "t", ...extra })
  it("refuses at 100 using Cloudflare's total_count even when Sedra's database knows fewer", async () => {
    const svc = fakeService(); net = fakeNetwork({ cfTotal: 100 })
    await expect(addDomain(containerOf(svc), "ten_a", "www.shop.com")).rejects.toMatchObject({ details: { reason: "custom_domain_capacity", limit: 100 } })
    expect(svc.createDomains).not.toHaveBeenCalled()
  })
  it("never creates the hostname at the limit: the row stays verified with a platform_capacity error", async () => {
    const svc = fakeService([verifiedRow()]); net = fakeNetwork({ cfTotal: 100 })
    const out = await syncCustomDomains(containerOf(svc))
    expect(out.errors).toBe(1)
    expect(net.calls.some((c) => c.startsWith("POST /custom_hostnames"))).toBe(false)
    expect(svc.rows[0].status).toBe("verified"); expect(svc.rows[0].dns_status.errors[0].code).toBe("platform_capacity")
  })
  it("uses the larger of the two counts: Sedra's database at 100 also blocks", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ tenant_id: `t${i}`, hostname: `www.s${i}.com`, kind: "custom", status: "active", provider_ref: `ch_${i}`, verification_token: "t" }))
    const svc = fakeService([...full, verifiedRow()]); net = fakeNetwork({ cfTotal: 3 })
    await syncCustomDomains(containerOf(svc))
    expect(net.hostnames).toHaveLength(0)
  })
  it("allows creation below the limit, warns at 80 and reports it on the status read", async () => {
    const warn = jest.fn(); const svc = fakeService([verifiedRow()]); net = fakeNetwork({ cfTotal: 85 })
    const c = containerOf(svc, warn)
    await syncCustomDomains(c)
    expect(net.hostnames).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/capacity warning: 85 of 100/))
    const cap = await customHostnameCapacity(c)
    expect(cap).toMatchObject({ state: "warning", cloudflare_count: 85, limit: 100, warn_at: 80, edge_configured: true })
  })
  it("fails closed when Cloudflare's count cannot be read", async () => {
    const svc = fakeService([verifiedRow()]); net = fakeNetwork()
    const orig = globalThis.fetch
    globalThis.fetch = (async (input: any, init: any) => { const u = new URL(typeof input === "string" ? input : input.url); if (u.pathname.endsWith("/custom_hostnames") && !u.search.includes("hostname=")) return new Response(JSON.stringify({ success: false, errors: [{ code: 9109, message: "denied" }] }), { status: 403 }); return orig(input, init) }) as any
    await syncCustomDomains(containerOf(svc))
    expect(net.hostnames).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ scheduled job (G4) */

describe("custom-domain sync job", () => {
  const row = (over: Row = {}) => ({ tenant_id: "ten_a", hostname: "www.shop.com", kind: "custom", status: "provisioning", provider_ref: "ch_1", verification_token: "t", ...over })
  it("activates a domain once Cloudflare reports hostname and certificate active, and updates statuses on the way", async () => {
    const svc = fakeService([row()]); net = fakeNetwork()
    net.hostnames.push({ id: "ch_1", hostname: "www.shop.com", status: "pending", ssl: { status: "pending_validation", validation_errors: [{ message: "CAA record blocks" }] }, verification_errors: [] })
    const c = containerOf(svc)
    await syncCustomDomains(c)
    expect(svc.rows[0]).toMatchObject({ status: "provisioning", ssl_status: "pending_validation" })
    expect(svc.rows[0].dns_status.errors[0].code).toBe("caa_blocks")
    net.hostnames[0].status = "active"; net.hostnames[0].ssl = { status: "active", validation_errors: [] }
    const out = await syncCustomDomains(c)
    expect(out.activated).toBe(1); expect(svc.rows[0]).toMatchObject({ status: "active", ssl_status: "active", is_primary: true }); expect(svc.rows[0].dns_status.errors).toEqual([])
  })
  it("reads only waiting custom domains: active, failed and removed rows cost no Cloudflare call", async () => {
    const svc = fakeService([row({ status: "active" }), row({ hostname: "www.b.com", status: "failed" }), row({ hostname: "www.c.com", status: "removed" }), row({ hostname: "x.sedra.one", kind: "sedra_subdomain", status: "verified" })]); net = fakeNetwork()
    const out = await syncCustomDomains(containerOf(svc))
    expect(out.examined).toBe(0); expect(net.calls).toEqual([])
  })
  it("verifies pending domains when the TXT appears, and stops waiting after 7 days", async () => {
    const svc = fakeService([row({ status: "pending_verification", provider_ref: null, verification_token: "tok" }), row({ hostname: "www.old.com", status: "pending_verification", provider_ref: null, created_at: new Date(Date.now() - 8 * 86400_000) })])
    net = fakeNetwork({ txt: verifiedTxt("www.shop.com", "tok") })
    const out = await syncCustomDomains(containerOf(svc))
    expect(out.verified).toBe(1); expect(svc.rows[0].status).toBe("provisioning")
    expect(svc.rows[1].dns_status.expired).toBe(true); expect(domainView(svc.rows[1]).step).toBe("error")
    const again = await syncCustomDomains(containerOf(svc))
    expect(again.skipped_expired).toBe(1)
  })
  it("recreates a hostname that was deleted at Cloudflare by hand, and keeps going when one row fails", async () => {
    const svc = fakeService([row({ provider_ref: "ch_gone" }), row({ hostname: "www.ok.com", provider_ref: "ch_ok" })]); net = fakeNetwork()
    net.hostnames.push({ id: "ch_ok", hostname: "www.ok.com", status: "active", ssl: { status: "active" } })
    await syncCustomDomains(containerOf(svc))
    expect(svc.rows[0].provider_ref).toMatch(/^ch_\d+$/); expect(svc.rows[0].provider_ref).not.toBe("ch_gone")
    expect(svc.rows[1].status).toBe("active")
  })
  it("does nothing at Cloudflare while edge provisioning is not configured", async () => {
    delete process.env.CLOUDFLARE_SAAS_API_TOKEN
    const svc = fakeService([row({ status: "verified", provider_ref: null })]); net = fakeNetwork()
    await syncCustomDomains(containerOf(svc))
    expect(net.calls).toEqual([]); expect(svc.rows[0].status).toBe("verified")
  })
})

describe("subdomain case (for example shop-test.example.com)", () => {
  const sub = { kind: "custom", hostname: "shop-test.example.com", status: "pending_verification", verification_token: "tok" }
  it("gives a CNAME to sites.sedra.one plus the TXT, no root, ALIAS or redirect advice, and a do-not-touch-email warning", () => {
    for (const p of ["cloudflare", "godaddy", "namecheap", "google_squarespace", "generic"] as const) {
      const i = buildInstructions(sub, { id: p, detected: true })
      expect(i.records.map((r) => `${r.type} ${r.name}`)).toEqual(["CNAME shop-test.example.com", "TXT _sedra-verify.shop-test.example.com"])
      expect(i.root_domain).toBeNull()
      const text = JSON.stringify([i.steps, i.note])
      expect(text).not.toMatch(/ALIAS|ANAME|flatten/i)
      expect(i.steps.en.join(" ")).toContain('"shop-test"')
      expect(i.warnings.en.join(" ")).toMatch(/MX/); expect(i.warnings.ar.length).toBe(2)
    }
  })
  it("is stored as entered (not turned into www) and verified automatically", async () => {
    const svc = fakeService(); net = fakeNetwork()
    const d = await addDomain(containerOf(svc), "ten_a", "shop-test.example.com")
    expect(d.hostname).toBe("shop-test.example.com"); expect(d.normalized_to_www).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ lifecycle closure: serving, replacement, removal */

const LIVE = { published: true, offline: false, business_active: true, test_business: false }
describe("serving: a verified domain is not complete until the website is served through it", () => {
  const active = { kind: "custom", status: "active" }
  it("serves only when the domain is active and the website is published and online", () => {
    expect(servingOf(active, LIVE)).toEqual({ serving: true, serving_blockers: [] })
    expect(servingOf(active, { ...LIVE, published: false }).serving_blockers.map((b) => b.code)).toEqual(["website_not_published"])
    expect(servingOf(active, { ...LIVE, offline: true }).serving_blockers.map((b) => b.code)).toEqual(["website_offline"])
    expect(servingOf(active, { ...LIVE, business_active: false }).serving).toBe(false)
    expect(servingOf(active, { ...LIVE, test_business: true }).serving).toBe(false)
    expect(servingOf({ kind: "custom", status: "provisioning" }, LIVE).serving_blockers[0].code).toBe("domain_not_active")
    expect(servingOf({ kind: "custom", status: "verified" }, LIVE).serving).toBe(false)
  })
  it("blockers are bilingual", () => {
    const b = servingOf(active, { ...LIVE, published: false }).serving_blockers[0]
    expect(b.en).toMatch(/not published/); expect(b.ar.length).toBeGreaterThan(10)
  })
  it("summarises for Website Studio: none, setting_up, needs_attention, ready_not_serving, serving", () => {
    const row = (o: Row) => ({ kind: "custom", hostname: "www.a.com", status: "active", ...o })
    expect(domainSummary([], LIVE).state).toBe("none")
    expect(domainSummary([{ kind: "sedra_subdomain", hostname: "x.sedra.one", status: "active" }], LIVE).state).toBe("none")
    expect(domainSummary([row({ status: "pending_verification" })], LIVE).state).toBe("setting_up")
    expect(domainSummary([row({ status: "failed" })], LIVE).state).toBe("needs_attention")
    expect(domainSummary([row({})], { ...LIVE, published: false }).state).toBe("ready_not_serving")
    const s = domainSummary([row({ hostname: "www.b.com", status: "provisioning" }), row({ is_primary: true })], LIVE)
    expect(s).toMatchObject({ state: "serving", serving_host: "www.a.com" })
  })
})

describe("replacement and removal", () => {
  const live = (o: Row = {}) => ({ tenant_id: "ten_a", kind: "custom", status: "active", provider_ref: "ch_1", verification_token: "t", ...o })
  it("removing the primary domain promotes another live custom domain of the same business", async () => {
    const svc = fakeService([live({ hostname: "www.a.com", is_primary: true }), live({ hostname: "www.b.com", provider_ref: "ch_2" }), live({ hostname: "www.c.com", tenant_id: "ten_b", provider_ref: "ch_3" })]); net = fakeNetwork()
    net.hostnames.push({ id: "ch_1", hostname: "www.a.com", status: "active", ssl: { status: "active" } })
    await removeDomain(containerOf(svc), "ten_a", "dom_1")
    expect(svc.rows[0]).toMatchObject({ status: "removed", is_primary: false })
    expect(svc.rows[1].is_primary).toBe(true); expect(svc.rows[2].is_primary).toBe(false)
  })
  it("refuses to mark a Cloudflare-connected domain removed when the edge is not configured (no orphaned hostname)", async () => {
    const svc = fakeService([live({ hostname: "www.a.com" })]); net = fakeNetwork()
    delete process.env.CLOUDFLARE_SAAS_API_TOKEN
    await expect(removeDomain(containerOf(svc), "ten_a", "dom_1")).rejects.toMatchObject({ details: { reason: "edge_not_configured" } })
    expect(svc.rows[0].status).toBe("active")
  })
  it("only a live custom domain can be primary", async () => {
    const svc = fakeService([live({ hostname: "www.a.com", status: "verified" }), live({ hostname: "www.b.com" })])
    await expect(setPrimary(containerOf(svc), "ten_a", "dom_1")).rejects.toMatchObject({ details: { reason: "domain_not_active" } })
    await expect(setPrimary(containerOf(svc), "ten_b", "dom_2")).rejects.toBeDefined()
    expect((await setPrimary(containerOf(svc), "ten_a", "dom_2")).is_primary).toBe(true)
  })
  it("a replacement domain becomes primary when live and releases the old one at Cloudflare", async () => {
    const svc = fakeService([live({ hostname: "www.old.com", is_primary: true })]); net = fakeNetwork()
    net.hostnames.push({ id: "ch_1", hostname: "www.old.com", status: "active", ssl: { status: "active" } })
    net.routes.push({ id: "rt_0", pattern: "www.old.com/*", script: "sedra-sites" })
    const c = containerOf(svc)
    const added = await addDomain(c, "ten_a", "www.new.com", { replaces_domain_id: "dom_1" })
    expect(svc.rows[1].dns_status.replaces).toBe("dom_1")
    net.restore(); net = fakeNetwork({ txt: verifiedTxt("www.new.com", svc.rows[1].verification_token) })
    net.hostnames.push({ id: "ch_1", hostname: "www.old.com", status: "active", ssl: { status: "active" } })
    net.routes.push({ id: "rt_0", pattern: "www.old.com/*", script: "sedra-sites" })
    await checkDomain(c, "ten_a", added.id)
    net.hostnames.find((h) => h.hostname === "www.new.com")!.status = "active"; net.hostnames.find((h) => h.hostname === "www.new.com")!.ssl = { status: "active", validation_errors: [] }
    await syncCustomDomains(c)
    expect(svc.rows[1]).toMatchObject({ status: "active", is_primary: true })
    expect(svc.rows[0]).toMatchObject({ status: "removed", is_primary: false })
    expect(net.hostnames.map((h) => h.hostname)).toEqual(["www.new.com"])
  })
  it("refuses to replace another business's domain, a removed one, or itself", async () => {
    const svc = fakeService([live({ hostname: "www.a.com", tenant_id: "ten_b" }), live({ hostname: "www.r.com", status: "removed" })]); net = fakeNetwork()
    await expect(addDomain(containerOf(svc), "ten_a", "www.n.com", { replaces_domain_id: "dom_1" })).rejects.toMatchObject({ code: "not_found" })
    await expect(addDomain(containerOf(svc), "ten_a", "www.n.com", { replaces_domain_id: "dom_2" })).rejects.toMatchObject({ code: "not_found" })
    expect(svc.rows).toHaveLength(2)
  })
  it("a hostname created at Cloudflare while the domain is removed is released again (no orphan)", async () => {
    const svc = fakeService([{ tenant_id: "ten_a", hostname: "www.a.com", kind: "custom", status: "verified", verification_token: "t" }]); net = fakeNetwork()
    const c = containerOf(svc)
    const orig = (svc.listDomains as jest.Mock).getMockImplementation()!
    let removedOnce = false
    ;(svc.listDomains as jest.Mock).mockImplementation(async (f: Row, o: Row) => {
      // The merchant removes the domain after the sync read it, while Cloudflare is being called.
      if (!removedOnce && f.provider_ref) { removedOnce = true; svc.rows[0].status = "removed" }
      return orig(f, o)
    })
    await syncCustomDomains(c)
    expect(svc.rows[0].status).toBe("removed")
    expect(net.hostnames).toHaveLength(0)
  })
  /** Takes over the claim (tenant change) the moment the sync reads the database count, i.e. while Cloudflare is being called. */
  const takeOverDuringSync = (svc: any, patch: Row) => {
    const orig = (svc.listDomains as jest.Mock).getMockImplementation()!
    let done = false
    ;(svc.listDomains as jest.Mock).mockImplementation(async (f: Row, o: Row) => {
      if (!done && f.provider_ref) { done = true; Object.assign(svc.rows[0], patch) }
      return orig(f, o)
    })
  }
  const deletes = () => net.calls.filter((x) => x.startsWith("DELETE"))
  it("a tenant change never releases at Cloudflare: the other business's claim keeps its hostname and route", async () => {
    const svc = fakeService([{ tenant_id: "ten_a", hostname: "www.a.com", kind: "custom", status: "verified", verification_token: "t" }]); net = fakeNetwork()
    takeOverDuringSync(svc, { tenant_id: "ten_b", status: "pending_verification", verification_token: "tb", provider_ref: null })
    await syncCustomDomains(containerOf(svc))
    expect(svc.rows[0]).toMatchObject({ tenant_id: "ten_b", status: "pending_verification", provider_ref: null })
    expect(deletes()).toEqual([])
    expect(net.hostnames.map((h) => h.hostname)).toEqual(["www.a.com"])
  })
  it("two businesses asking for the same hostname at once: the second claim's edge hostname and route survive the first's sync", async () => {
    const svc = fakeService([{ tenant_id: "ten_a", hostname: "www.a.com", kind: "custom", status: "verified", verification_token: "t" }]); net = fakeNetwork()
    // Business B's claim already provisioned the (shared by name) hostname and route while A's sync was still running.
    net.hostnames.push({ id: "ch_b", hostname: "www.a.com", status: "pending", ssl: { status: "initializing", validation_errors: [] }, verification_errors: [] })
    net.routes.push({ id: "rt_b", pattern: "www.a.com/*", script: "sedra-sites" })
    takeOverDuringSync(svc, { tenant_id: "ten_b", status: "provisioning", verification_token: "tb", provider_ref: "ch_b" })
    await syncCustomDomains(containerOf(svc))
    expect(svc.rows[0]).toMatchObject({ tenant_id: "ten_b", provider_ref: "ch_b" })
    expect(deletes()).toEqual([])
    expect(net.hostnames.map((h) => h.id)).toEqual(["ch_b"]); expect(net.routes.map((r) => r.id)).toEqual(["rt_b"])
  })
  it("a removed row whose hostname another live row still points at is not released either", async () => {
    const svc = fakeService([{ tenant_id: "ten_a", hostname: "www.a.com", kind: "custom", status: "verified", verification_token: "t" }, { tenant_id: "ten_b", hostname: "www.b.com", kind: "custom", status: "provisioning", provider_ref: "ch_1", verification_token: "tb" }]); net = fakeNetwork()
    takeOverDuringSync(svc, { status: "removed" })
    await syncCustomDomains(containerOf(svc))
    expect(svc.rows[0].status).toBe("removed")
    expect(deletes()).toEqual([])
  })
  it("a failed release of the orphaned hostname is logged, not thrown", async () => {
    const svc = fakeService([{ tenant_id: "ten_a", hostname: "www.a.com", kind: "custom", status: "verified", verification_token: "t" }]); net = fakeNetwork()
    const inner = globalThis.fetch
    globalThis.fetch = (async (i: any, init: any = {}) => (init.method === "DELETE" ? new Response("{}", { status: 500 }) : inner(i, init))) as any
    const warn = jest.fn()
    takeOverDuringSync(svc, { status: "removed" })
    await expect(syncCustomDomains(containerOf(svc, warn))).resolves.toBeDefined()
    expect(warn.mock.calls.some((x) => /orphaned custom hostname/.test(String(x[0])))).toBe(true)
  })
  describe("a failed release of the replaced domain is retried by the sync job", () => {
    const seed = () => {
      const svc = fakeService([
        { tenant_id: "ten_a", hostname: "www.old.com", kind: "custom", status: "active", is_primary: true, provider_ref: "ch_old", verification_token: "o" },
        { tenant_id: "ten_a", hostname: "www.new.com", kind: "custom", status: "provisioning", provider_ref: "ch_new", verification_token: "n", dns_status: { replaces: "dom_1" } },
      ])
      net = fakeNetwork()
      net.hostnames.push({ id: "ch_old", hostname: "www.old.com", status: "active", ssl: { status: "active" } }, { id: "ch_new", hostname: "www.new.com", status: "active", ssl: { status: "active", validation_errors: [] } })
      net.routes.push({ id: "rt_old", pattern: "www.old.com/*", script: "sedra-sites" })
      return svc
    }
    it("keeps the marker and the old domain while Cloudflare refuses, then releases and clears it", async () => {
      const svc = seed()
      const inner = globalThis.fetch
      let fail = true
      globalThis.fetch = (async (i: any, init: any = {}) => (fail && init.method === "DELETE" ? new Response("{}", { status: 500 }) : inner(i, init))) as any
      const warn = jest.fn(), c = containerOf(svc, warn)
      await syncCustomDomains(c)
      expect(svc.rows[1]).toMatchObject({ status: "active", is_primary: true }); expect(svc.rows[1].dns_status.replaces).toBe("dom_1")
      expect(svc.rows[0]).toMatchObject({ status: "active", is_primary: false })
      expect(warn.mock.calls.some((x) => /could not be released yet/.test(String(x[0])))).toBe(true)
      // Still failing: the next run tries again and keeps the marker.
      const again = await syncCustomDomains(c)
      expect(again.released).toBe(0); expect(svc.rows[1].dns_status.replaces).toBe("dom_1")
      fail = false
      const ok = await syncCustomDomains(c)
      expect(ok.released).toBe(1)
      expect(svc.rows[0]).toMatchObject({ status: "removed", provider_ref: null })
      expect(svc.rows[1].dns_status.replaces).toBeUndefined(); expect(svc.rows[1]).toMatchObject({ status: "active", is_primary: true })
      expect(net.hostnames.map((h) => h.id)).toEqual(["ch_new"]); expect(net.routes).toEqual([])
      // Done: later runs make no Cloudflare call for it.
      net.calls.length = 0
      await syncCustomDomains(c)
      expect(net.calls).toEqual([])
    })
    it("only clears the marker when the replaced domain is already removed (idempotent)", async () => {
      const svc = seed(); svc.rows[0].status = "removed"; svc.rows[0].provider_ref = null
      const out = await syncCustomDomains(containerOf(svc))
      expect(out.errors).toBe(0); expect(svc.rows[1].dns_status.replaces).toBeUndefined()
      expect(net.calls.filter((x) => x.startsWith("DELETE"))).toEqual([])
    })
    it("never releases a domain of another business named by the marker", async () => {
      const svc = seed(); svc.rows[0].tenant_id = "ten_b"
      await syncCustomDomains(containerOf(svc))
      expect(svc.rows[0].status).toBe("active"); expect(net.calls.filter((x) => x.startsWith("DELETE"))).toEqual([])
    })
  })
})
