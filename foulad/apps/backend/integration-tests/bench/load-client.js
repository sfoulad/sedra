/* eslint-disable */
/**
 * Load client for the opt-in storefront gate benchmark (storefront-state-load.spec.ts). A separate process on purpose:
 * Core's CPU is then measured on the test process alone, without the client's own cost. Plain node http with a keep-alive
 * agent. Prints one JSON object on stdout.
 *
 * argv[2]: JSON { base, path, keys: string[], calls?, duration_ms?, concurrency, sign?: { secret, ips: string[] }, records?: boolean }
 *   - keys: publishable keys, request i uses keys[i % keys.length]
 *   - sign: signs the shopper IP like the storefront Worker (x-sedra-client-ip, -ts, -sig); request i uses ips[i % ips.length]
 *   - records: also return one { s, e, status, state } per request (epoch ms, comparable with the parent's clock)
 */
const http = require("http")
const crypto = require("crypto")
const { performance } = require("perf_hooks")

const a = JSON.parse(process.argv[2])
const url = new URL(a.base)
const agent = new http.Agent({ keepAlive: true, maxSockets: a.concurrency })
const now = () => performance.timeOrigin + performance.now()

function once(i) {
  const headers = { "x-publishable-api-key": a.keys[i % a.keys.length] }
  if (a.sign) {
    const ip = a.sign.ips[i % a.sign.ips.length]
    const ts = String(Math.floor(Date.now() / 1000))
    headers["x-sedra-client-ip"] = ip
    headers["x-sedra-client-ip-ts"] = ts
    headers["x-sedra-client-ip-sig"] = crypto.createHmac("sha256", a.sign.secret).update(`storefront:${ip}.${ts}`).digest("base64url")
  }
  return new Promise((resolve) => {
    const s = now()
    const req = http.request({ agent, host: url.hostname, port: url.port, path: a.path, method: "GET", headers }, (res) => {
      const chunks = []
      res.on("data", (c) => chunks.push(c))
      res.on("end", () => {
        let state = null
        let reason = null
        try {
          const b = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          state = b?.state?.state ?? null
          reason = b?.error?.details?.reason ?? null
        } catch {}
        resolve({ s, e: now(), status: res.statusCode, state, reason })
      })
    })
    req.on("error", () => resolve({ s, e: now(), status: 0, state: null, reason: "client_error" }))
    req.end()
  })
}

async function main() {
  const lat = []
  const codes = {}
  const recs = []
  let next = 0
  const t0 = now()
  const deadline = a.duration_ms ? t0 + a.duration_ms : Infinity
  const worker = async () => {
    for (;;) {
      const i = next++
      if (a.calls != null && i >= a.calls) return
      if (now() >= deadline) return
      const r = await once(i)
      lat.push(r.e - r.s)
      const k = r.status + (r.reason ? ":" + r.reason : "")
      codes[k] = (codes[k] ?? 0) + 1
      if (a.records) recs.push(r)
    }
  }
  await Promise.all(Array.from({ length: a.concurrency }, worker))
  process.stdout.write(JSON.stringify({ t0, t1: now(), wall_s: (now() - t0) / 1000, calls: lat.length, lat, codes, records: a.records ? recs : undefined }))
  agent.destroy()
}
main()
