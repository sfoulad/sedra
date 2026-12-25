import net from "net"
import { send } from "../push"

describe("APNs delivery timeout", () => {
  const saved = { ...process.env }
  afterEach(() => { process.env = { ...saved } })

  it("answers status 0 / timeout when the endpoint accepts the connection and never answers", async () => {
    process.env.APNS_TIMEOUT_MS = "300"
    process.env.APNS_TEAM_ID = "TEAMTEST01"
    process.env.APNS_KEY_ID = "KEYTEST001"
    process.env.APNS_BUNDLE_ID = "test.bundle"
    // A throwaway P-256 key generated for this test only.
    process.env.APNS_PRIVATE_KEY = require("crypto").generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    const sockets: net.Socket[] = []
    const server = net.createServer((s) => { sockets.push(s) }) // accepts, never speaks: the TLS handshake hangs
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as net.AddressInfo).port
    const t0 = Date.now()
    const out = await send(`127.0.0.1:${port}`, "00".repeat(32), { aps: { alert: "x" } })
    expect(out).toEqual({ status: 0, reason: "timeout" })
    expect(Date.now() - t0).toBeLessThan(3000)
    sockets.forEach((s) => s.destroy())
    await new Promise((r) => server.close(r))
  })
})
