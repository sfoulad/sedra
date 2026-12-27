import { EventEmitter } from "events"
import { Readable } from "stream"

const mockLookup = jest.fn()
jest.mock("dns/promises", () => ({ __esModule: true, default: { lookup: (...a: any[]) => mockLookup(...a) }, lookup: (...a: any[]) => mockLookup(...a) }))
const mockRequest = jest.fn()
jest.mock("https", () => ({ __esModule: true, default: { request: (...a: any[]) => mockRequest(...a) }, request: (...a: any[]) => mockRequest(...a) }))
jest.mock("../profile", () => ({ storeObject: jest.fn() }))
jest.mock("../business-modules", () => ({ entitlementsOf: jest.fn() }))
jest.mock("../website", () => ({ writeSiteJson: jest.fn() }))
jest.mock("../scope", () => ({ TenantScope: {} }))

import { fetchExternalImage } from "../media-library"
import { isBlockedAddress } from "../public-fetch"

/**
 * media.import_url address checks and pinned fetch. Everything is mocked: no DNS, no network.
 */
const PUBLIC = "93.184.216.34"
const fetchSpy = jest.fn()
beforeEach(() => { mockLookup.mockReset(); mockRequest.mockReset(); fetchSpy.mockReset(); (global as any).fetch = fetchSpy })

/** A fake https.request: `answer(opts)` decides the response; the pinned lookup is exercised exactly like Node would. */
function respond(answer: (opts: any) => { status: number; headers?: Record<string, string | undefined>; body?: Buffer | string | undefined } | any) {
  mockRequest.mockImplementation((opts: any, cb: any) => {
    const req: any = new EventEmitter()
    req.setTimeout = () => req
    req.destroy = (e?: Error) => { if (e) req.emit("error", e) }
    req.end = () => {
      const a = answer(opts)
      const res: any = Readable.from(a.body === undefined ? [] : [Buffer.from(a.body)])
      res.statusCode = a.status
      res.headers = a.headers ?? {}
      cb(res)
    }
    return req
  })
}
const reasonOf = async (p: Promise<unknown>) => { try { await p } catch (e: any) { return e.details?.reason ?? e.message } return "accepted" }
// Node 22 calls the lookup with { all: true } (happy eyeballs) and expects the array form; the single form is kept for older callers.
const connectedTo = (opts: any) => new Promise<string>((ok) => opts.lookup("whatever", { all: true }, (_e: any, list: Array<{ address: string; family: number }>) => ok(list[0].address)))
const connectedSingle = (opts: any) => new Promise<string>((ok) => opts.lookup("whatever", {}, (_e: any, address: string) => ok(address)))

describe("address table", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "198.18.0.1", "198.19.255.255", "192.0.0.192", "192.0.2.1", "198.51.100.7", "203.0.113.9", "192.88.99.1",
    "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "fe9a::1", "febf::1", "fec0::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::ffff:10.0.0.1", "0:0:0:0:0:ffff:c0a8:101", "::127.0.0.1",
    "64:ff9b::a9fe:a9fe", "64:ff9b::7f00:1", "64:ff9b:1::1", "2002:7f00:1::", "2002:a9fe:a9fe::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:db8::1", "100::1",
    "4000::1", "8000::1", "c000::1", "1::1", "3fff::1", "::2",
    "not-an-ip", "1.2.3", "::ffff:1.2.3.999",
  ])("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true))
  it.each([PUBLIC, "8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1", "198.17.0.1", "198.20.0.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:808:808"])("allows public %s", (ip) => expect(isBlockedAddress(ip)).toBe(false))
})

describe("connection details", () => {
  it("does not use a shared connection pool and pins an address that is not reused", async () => {
    mockLookup.mockResolvedValue([{ address: PUBLIC, family: 4 }])
    respond(() => ({ status: 200, headers: { "content-type": "image/png" }, body: "x" }))
    await fetchExternalImage("https://pool.example/x.png")
    expect(mockRequest.mock.calls[0][0].agent).toBe(false)
  })

  it("closes the response of every redirect hop", async () => {
    mockLookup.mockResolvedValue([{ address: PUBLIC, family: 4 }])
    const destroyed: boolean[] = []
    mockRequest.mockImplementation((opts: any, cb: any) => {
      const req: any = new EventEmitter()
      req.setTimeout = () => req
      req.destroy = () => undefined
      req.end = () => {
        const redirect = destroyed.length === 0
        const res: any = Readable.from([Buffer.from("x")])
        res.statusCode = redirect ? 302 : 200
        res.headers = redirect ? { location: "https://other.example/y.png" } : { "content-type": "image/png" }
        if (redirect) { const d = res.destroy.bind(res); res.destroy = (...a: any[]) => { destroyed.push(true); return d(...a) } }
        else destroyed.push(false)
        cb(res)
      }
      return req
    })
    await fetchExternalImage("https://first.example/x.png")
    expect(destroyed[0]).toBe(true)
  })
})

describe("fetchExternalImage", () => {
  it.each([
    ["IPv4-mapped IPv6 loopback, hex form", "::ffff:7f00:1"], ["IPv4-mapped metadata address, hex form", "::ffff:a9fe:a9fe"], ["NAT64 metadata", "64:ff9b::a9fe:a9fe"],
    ["6to4 loopback", "2002:7f00:1::"], ["site-local", "fec0::1"], ["benchmark range", "198.18.0.1"], ["plain private", "10.0.0.5"], ["cloud metadata", "169.254.169.254"],
  ])("refuses a host that resolves to %s and never connects", async (_n, address) => {
    mockLookup.mockResolvedValue([{ address, family: address.includes(":") ? 6 : 4 }])
    expect(await reasonOf(fetchExternalImage("https://pin.example/x.png"))).toBe("url_not_allowed")
    expect(mockRequest).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("refuses when ANY returned address is private (mixed answers)", async () => {
    mockLookup.mockResolvedValue([{ address: PUBLIC, family: 4 }, { address: "::ffff:7f00:1", family: 6 }])
    expect(await reasonOf(fetchExternalImage("https://mixed.example/x.png"))).toBe("url_not_allowed")
    expect(mockRequest).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each(["https://[::1]/x.png", "https://[::ffff:7f00:1]/x.png", "https://[::ffff:a9fe:a9fe]/x.png", "https://127.0.0.1/x.png", "https://2130706433/x.png", "https://0x7f.1/x.png", "https://169.254.169.254/latest/meta-data/"])("refuses the literal address %s without a DNS lookup that could bypass it", async (u) => {
    mockLookup.mockResolvedValue([{ address: PUBLIC, family: 4 }])
    expect(await reasonOf(fetchExternalImage(u))).toBe("url_not_allowed")
    expect(mockRequest).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("pins the connection to the address it checked", async () => {
    // The first answer is public; a later answer would be an internal address and must never be used.
    mockLookup.mockResolvedValueOnce([{ address: PUBLIC, family: 4 }]).mockResolvedValue([{ address: "127.0.0.1", family: 4 }])
    let connected = ""
    respond((opts) => { void connectedTo(opts).then((a) => { connected = a }); return { status: 200, headers: { "content-type": "image/png" }, body: "x" } })
    await fetchExternalImage("https://pin.example/x.png")
    await new Promise((r) => setImmediate(r))
    expect(mockLookup).toHaveBeenCalledTimes(1)
    expect(connected).toBe(PUBLIC)
    expect(await connectedSingle(mockRequest.mock.calls[0][0])).toBe(PUBLIC)
    expect(await new Promise((ok) => mockRequest.mock.calls[0][0].lookup("x", { all: true }, (_e: any, l: any) => ok(l)))).toEqual([{ address: PUBLIC, family: 4 }])
    const opts = mockRequest.mock.calls[0][0]
    expect(opts.hostname).toBe("pin.example")
    expect(opts.servername).toBe("pin.example")
    expect(opts.port).toBe(443)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("re-checks every redirect hop (redirect to a private name, a literal IPv6 form, plain http, a port, credentials)", async () => {
    for (const [location, want] of [["https://internal.example/a", "url_not_allowed"], ["https://[::ffff:a9fe:a9fe]/a", "url_not_allowed"], ["http://cdn.example/a", "https_only"], ["https://cdn.example:8443/a", "url_not_allowed"], ["https://user:pw@cdn.example/a", "url_not_allowed"]] as const) {
      mockLookup.mockReset(); mockRequest.mockReset()
      mockLookup.mockImplementation(async (h: string) => [{ address: h === "internal.example" ? "10.0.0.9" : PUBLIC, family: 4 }])
      respond(() => ({ status: 302, headers: { location } }))
      expect(await reasonOf(fetchExternalImage("https://start.example/x.png"))).toBe(want)
      expect(mockRequest).toHaveBeenCalledTimes(1)
    }
  })

  it("follows a redirect to another public host, pinning each hop separately, and stops after 4", async () => {
    mockLookup.mockImplementation(async (h: string) => [{ address: h === "a.example" ? "93.184.216.1" : "93.184.216.2", family: 4 }])
    const seen: string[] = []
    respond((opts) => { void connectedTo(opts).then((a) => seen.push(a)); return opts.hostname === "a.example" ? { status: 301, headers: { location: "https://b.example/y.png" } } : { status: 200, headers: { "content-type": "image/png" }, body: "ok" } })
    const r = await fetchExternalImage("https://a.example/x.png")
    await new Promise((res) => setImmediate(res))
    expect(r.final_url).toBe("https://b.example/y.png")
    expect(seen).toEqual(["93.184.216.1", "93.184.216.2"])
    mockRequest.mockReset(); mockLookup.mockResolvedValue([{ address: PUBLIC, family: 4 }])
    respond(() => ({ status: 302, headers: { location: "https://loop.example/n" } }))
    expect(await reasonOf(fetchExternalImage("https://loop.example/n"))).toBe("too_many_redirects")
  })

  it("limits size by header and by streamed bytes, and reports the response Content-Type for comparison with the bytes", async () => {
    mockLookup.mockResolvedValue([{ address: PUBLIC, family: 4 }])
    respond(() => ({ status: 200, headers: { "content-length": String(16 * 1024 * 1024) }, body: "x" }))
    expect(await reasonOf(fetchExternalImage("https://big.example/x.png"))).toBe("too_large")
    mockRequest.mockReset()
    respond(() => ({ status: 200, body: Buffer.alloc(16 * 1024 * 1024) }))
    expect(await reasonOf(fetchExternalImage("https://sneaky.example/x.png"))).toBe("too_large")
    mockRequest.mockReset()
    respond(() => ({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: "<html>" }))
    expect((await fetchExternalImage("https://page.example/x.png")).content_type).toBe("text/html; charset=utf-8")
    mockRequest.mockReset()
    respond(() => ({ status: 404 }))
    expect(await reasonOf(fetchExternalImage("https://gone.example/x.png"))).toBe("download_failed")
  })

  it("asks for an uncompressed body (no decompression bomb) and sends no cookies or credentials", async () => {
    mockLookup.mockResolvedValue([{ address: PUBLIC, family: 4 }])
    respond(() => ({ status: 200, body: "x" }))
    await fetchExternalImage("https://plain.example/x.png")
    const h = mockRequest.mock.calls[0][0].headers
    expect(h["accept-encoding"]).toBe("identity")
    expect(Object.keys(h).map((k) => k.toLowerCase())).not.toEqual(expect.arrayContaining(["cookie", "authorization"]))
  })
})
