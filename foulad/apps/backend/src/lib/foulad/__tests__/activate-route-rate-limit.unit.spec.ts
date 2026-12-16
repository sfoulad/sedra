jest.mock("../ai-authorization", () => ({ activateConnection: jest.fn(async () => ({ id: "apic_x", status: "active" })) }))
import { POST, ACTIVATE_LIMITS } from "../../../api/foulad/agent/connect/activate/route"
import { generateSecret } from "../keys"

/**
 * Review of #88: activation must not share one per-IP bucket for every assistant (the gateway's token endpoint calls
 * it for everyone). Limited per credential, and generously per signed caller IP.
 */
const call = async (token: string, ip = "203.0.113.9") => {
  const res: any = { statusCode: 200, headers: {} as Record<string, string>, setHeader(k: string, v: string) { this.headers[k] = v }, status(c: number) { this.statusCode = c; return this }, json(b: any) { this.body = b; return this } }
  await POST({ headers: { authorization: `Bearer ${token}`, "x-forwarded-for": ip }, socket: { remoteAddress: ip }, scope: {} } as any, res)
  return res.statusCode
}

describe("POST /sedra/agent/connect/activate rate limits", () => {
  it("many different connections from one IP (an assistant backend) are not throttled at 30 a minute", async () => {
    for (let i = 0; i < 40; i++) expect(await call(generateSecret("ai").token)).toBe(200)
  })
  it("one credential is limited on its own", async () => {
    const t = generateSecret("ai").token
    for (let i = 0; i < ACTIVATE_LIMITS.perCredential; i++) expect(await call(t, "198.51.100.7")).toBe(200)
    expect(await call(t, "198.51.100.8")).toBe(429)
  })
})
