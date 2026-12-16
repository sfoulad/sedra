/** Stock store customer writes cannot set or wipe Sedra's server-owned metadata (sedra_* / foulad_*). */
import jwt from "jsonwebtoken"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { reservedMetadataKeys, storeCustomerMetadataGuard } from "../store-customer-metadata-guard"
import middlewares from "../../../api/middlewares"

const SECRET = "s".repeat(32)
const customer = { id: "cus_qa", metadata: { sedra_qa_identity: true, sedra_account_notice: { kind: "x" }, favourite: "oud" } }
const scope = { resolve: (k: string) => (k === ContainerRegistrationKeys.CONFIG_MODULE ? { projectConfig: { http: { jwtSecret: SECRET } } } : k === Modules.CUSTOMER ? { listCustomers: async () => [customer] } : undefined) }
const bearer = `Bearer ${jwt.sign({ actor_id: "cus_qa", actor_type: "customer" }, SECRET)}`
async function run(body: any, path = "/store/customers/me", authorization?: string) {
  const req: any = { body, originalUrl: path, headers: authorization ? { authorization } : {}, scope }
  const res: any = { statusCode: 200, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this } }
  const next = jest.fn()
  await storeCustomerMetadataGuard(req, res, next)
  return { req, res, next }
}

describe("store customer metadata guard", () => {
  it("refuses sedra_qa_identity, sedra_tokens_valid_after and foulad_* keys (any case)", async () => {
    for (const metadata of [{ sedra_qa_identity: true }, { sedra_tokens_valid_after: 0 }, { Foulad_x: 1 }, { ok: 1, SEDRA_account_notice: null }]) {
      const { res, next } = await run({ first_name: "A", metadata }, "/store/customers/me", bearer)
      expect([res.statusCode, next.mock.calls.length]).toEqual([400, 0])
    }
  })
  it("refuses null, arrays and scalars as metadata (a replacing write would wipe the server-owned keys)", async () => {
    for (const path of ["/store/customers", "/store/customers/me", "/store/customers/me/addresses", "/store/customers/me/addresses/addr_1"]) {
      for (const metadata of [null, [], "x", 1, true]) {
        const { res, next } = await run({ metadata }, path, bearer)
        expect([path, String(metadata), res.statusCode, next.mock.calls.length]).toEqual([path, String(metadata), 400, 0])
      }
    }
  })
  it("on /store/customers/me keeps the current server-owned keys in a replacing write", async () => {
    const { req, res, next } = await run({ metadata: { favourite: "amber" } }, "/store/customers/me", bearer)
    expect([res.statusCode, next.mock.calls.length]).toEqual([200, 1])
    expect(req.body.metadata).toEqual({ favourite: "amber", sedra_qa_identity: true, sedra_account_notice: { kind: "x" } })
  })
  it("on /store/customers/me metadata needs a bearer token (to know the customer)", async () => {
    const { res } = await run({ metadata: { favourite: "amber" } }, "/store/customers/me")
    expect(res.statusCode).toBe(400)
  })
  it("lets ordinary writes without metadata, and new customers' ordinary metadata, through", async () => {
    for (const [body, path] of [[{ first_name: "A" }, "/store/customers/me"], [{ metadata: { favourite: "oud" } }, "/store/customers"], [undefined, "/store/customers/me"]] as const) {
      const { res, next } = await run(body, path)
      expect([res.statusCode, next.mock.calls.length]).toEqual([200, 1])
    }
    expect(reservedMetadataKeys({ metadata: ["sedra_x"] })).toEqual([])
  })
  it("is registered on every stock store customer write route", () => {
    const routes = (middlewares as any).routes.filter((r: any) => r.middlewares?.includes(storeCustomerMetadataGuard))
    expect(routes.map((r: any) => [r.matcher, r.methods])).toEqual([
      ["/store/customers", ["POST"]], ["/store/customers/me", ["POST"]], ["/store/customers/me/addresses", ["POST"]], ["/store/customers/me/addresses/:address_id", ["POST"]],
    ])
  })
})
