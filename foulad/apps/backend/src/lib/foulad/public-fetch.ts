import dns from "dns/promises"
import https from "https"
import net from "net"
import { FouladError } from "./errors"

/**
 * Outbound fetch guard for media.import_url. Three rules:
 * 1. Every resolved address must be public: one range table for IPv4 and IPv6, including IPv4 carried inside IPv6
 *    (mapped in dotted or hex form, NAT64, 6to4, Teredo). Anything that cannot be parsed is blocked.
 * 2. The host is resolved ONCE per hop and the connection is pinned to the checked address (custom lookup), so a DNS
 *    answer that changes between check and connect is never used.
 * 3. Every redirect hop is checked again (https only, port 443, no credentials, public address).
 */
const blocked = () => new FouladError("invalid_input", "This link cannot be imported", { reason: "url_not_allowed" })

/** True for any IPv4 address that is not globally routable unicast. */
export function isBlockedV4(ip: string): boolean {
  const p = ip.split(".").map(Number)
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b, c] = p
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  )
}

function parseV6(raw: string): number[] | null {
  let s = raw.toLowerCase()
  if (s.includes("%") || s.includes("[")) return null
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s)
  if (dotted) {
    if (!net.isIPv4(dotted[2])) return null
    const q = dotted[2].split(".").map(Number)
    s = `${dotted[1]}${((q[0] << 8) | q[1]).toString(16)}:${((q[2] << 8) | q[3]).toString(16)}`
  }
  const halves = s.split("::")
  if (halves.length > 2) return null
  const part = (x: string) => (x === "" ? [] : x.split(":"))
  const head = part(halves[0])
  const tail = halves.length === 2 ? part(halves[1]) : []
  if (halves.length === 1 ? head.length !== 8 : head.length + tail.length > 7) return null
  const groups = [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null
  return groups.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 255] })
}

/** True for any IPv6 address that is not globally routable unicast, or that embeds a blocked IPv4 address. */
export function isBlockedV6(ip: string): boolean {
  const b = parseV6(ip)
  if (!b) return true
  const v4 = (o: number) => `${b[o]}.${b[o + 1]}.${b[o + 2]}.${b[o + 3]}`
  if (b.slice(0, 10).every((x) => x === 0)) {
    if (b[10] === 0xff && b[11] === 0xff) return isBlockedV4(v4(12)) // ::ffff:a.b.c.d in dotted or hex form
    return true // ::, ::1 and the deprecated IPv4-compatible ::a.b.c.d
  }
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return true // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (b[0] === 0x20 && b[1] === 0x02) return true // 2002::/16 (6to4)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true // 2001::/32 (Teredo)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true // 2001:db8::/32 (documentation)
  if (b[0] === 0x01 && b[1] === 0x00 && b.slice(2, 8).every((x) => x === 0)) return true // 100::/64 (discard)
  if ((b[0] & 0xfe) === 0xfc) return true // fc00::/7 (unique local)
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true // fe80::/10 (link local)
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true // fec0::/10 (site local)
  if (b[0] === 0xff) return true // multicast
  if (b[0] === 0x3f && b[1] === 0xff && (b[2] & 0xf0) === 0) return true // 3fff::/20 (documentation)
  // Only 2000::/3 (global unicast) is allowed; every other prefix is refused.
  return (b[0] & 0xe0) !== 0x20
}

export function isBlockedAddress(ip: string): boolean {
  const kind = net.isIP(ip)
  if (kind === 4) return isBlockedV4(ip)
  if (kind === 6) return isBlockedV6(ip)
  return true
}

export type Lookup = (host: string) => Promise<Array<{ address: string; family: number }>>
export type RequestFn = (opts: https.RequestOptions, cb: (res: import("http").IncomingMessage) => void) => import("http").ClientRequest

export type GuardOptions = { lookup?: Lookup; request?: RequestFn; maxBytes: number; maxHops?: number; totalMs?: number; hopMs?: number; userAgent?: string; accept?: string }
export type GuardedResponse = { body: Buffer; final_url: string; content_type: string | null }

const defaultLookup: Lookup = (host) => dns.lookup(host, { all: true, verbatim: true }).catch(() => [])

/** Resolves once and returns the first checked address; throws unless EVERY returned address is public. */
export async function resolvePublic(host: string, lookup: Lookup = defaultLookup) {
  const h = host.replace(/^\[|\]$/g, "")
  const addrs = net.isIP(h) ? [{ address: h, family: net.isIP(h) }] : await lookup(h)
  if (!addrs.length || addrs.some((a) => isBlockedAddress(a.address))) throw blocked()
  return addrs[0]
}

function once(url: URL, pin: { address: string; family: number }, o: GuardOptions, signal: AbortSignal): Promise<{ status: number; location: string | null; type: string | null; body: Buffer }> {
  const request: RequestFn = o.request ?? ((opts, cb) => https.request(opts, cb))
  return new Promise((resolve, reject) => {
    const req = request({
      protocol: "https:", hostname: url.hostname.replace(/^\[|\]$/g, ""), port: 443, path: `${url.pathname}${url.search}`, method: "GET", signal, agent: false,
      servername: net.isIP(url.hostname.replace(/^\[|\]$/g, "")) ? undefined : url.hostname,
      headers: { "user-agent": o.userAgent ?? "SedraMediaImport/1.0", accept: o.accept ?? "image/*", "accept-encoding": "identity", host: url.host },
      // The connection goes to the address that was checked, whatever DNS says now.
      lookup: ((_h: string, opts: any, cb: any) => (opts?.all ? cb(null, [{ address: pin.address, family: pin.family }]) : cb(null, pin.address, pin.family))) as any,
    }, (res) => {
      const status = res.statusCode ?? 0
      const location = typeof res.headers.location === "string" ? res.headers.location : null
      const type = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : null
      if (status >= 300 && status < 400) { res.destroy(); resolve({ status, location, type, body: Buffer.alloc(0) }); return }
      if (Number(res.headers["content-length"] ?? 0) > o.maxBytes) { res.destroy(); reject(new FouladError("invalid_input", "The image is larger than 15 MB", { reason: "too_large", max_bytes: o.maxBytes })); return }
      const chunks: Buffer[] = []
      let n = 0
      res.on("data", (ch: Buffer) => {
        n += ch.length
        if (n > o.maxBytes) { res.destroy(); reject(new FouladError("invalid_input", "The image is larger than 15 MB", { reason: "too_large", max_bytes: o.maxBytes })); return }
        chunks.push(ch)
      })
      res.on("end", () => resolve({ status, location, type, body: Buffer.concat(chunks) }))
      res.on("error", reject)
    })
    req.on("error", (e: any) => reject(e instanceof FouladError ? e : new FouladError("conflict", "The image could not be downloaded", { reason: "download_failed" })))
    req.setTimeout?.(o.hopMs ?? 10_000, () => req.destroy(new Error("timeout")))
    req.end?.()
  })
}

/** Downloads one public https resource under the three rules above. Size and time limited; redirects followed (max 4). */
export async function fetchPublicHttps(rawUrl: string, o: GuardOptions): Promise<GuardedResponse> {
  let url: URL
  try { url = new URL(rawUrl) } catch { throw blocked() }
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), o.totalMs ?? 20_000)
  try {
    for (let hop = 0; hop <= (o.maxHops ?? 4); hop++) {
      if (url.protocol !== "https:") throw new FouladError("invalid_input", "Only https links can be imported", { reason: "https_only" })
      if (url.username || url.password || (url.port && url.port !== "443")) throw blocked()
      const pin = await resolvePublic(url.hostname, o.lookup)
      const r = await once(url, pin, o, ctl.signal)
      if (r.status >= 300 && r.status < 400 && r.location) { url = new URL(r.location, url); continue }
      if (r.status < 200 || r.status >= 300) throw new FouladError("conflict", `The image could not be downloaded (HTTP ${r.status})`, { reason: "download_failed" })
      return { body: r.body, final_url: url.toString(), content_type: r.type }
    }
    throw new FouladError("invalid_input", "Too many redirects", { reason: "too_many_redirects" })
  } catch (e) {
    if (e instanceof FouladError) throw e
    throw new FouladError("conflict", "The image could not be downloaded", { reason: "download_failed" })
  } finally {
    clearTimeout(timer)
  }
}
