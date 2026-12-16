/**
 * POST /sedra/customer/auth/id-token: the request body rules (the route helper is replaced so only the schema is
 * exercised). Apple needs its raw nonce, at least 16 characters, as on the app route.
 */
jest.mock("../../../api/foulad/customer/_lib", () => ({ route: (opts: any) => opts }))
jest.mock("../account-center", () => ({}))
jest.mock("../customer-auth", () => ({}))
jest.mock("../errors", () => ({ FouladError: class {} }))
import { POST } from "../../../api/foulad/customer/auth/id-token/route"

const body = (POST as any).body
const TOKEN = "eyJ" + "a".repeat(40)

describe("customer id-token body", () => {
  it("refuses Apple without a nonce or with a nonce shorter than 16 characters", () => {
    expect(body.safeParse({ provider: "apple", id_token: TOKEN }).success).toBe(false)
    expect(body.safeParse({ provider: "apple", id_token: TOKEN, nonce: "short-nonce" }).success).toBe(false)
    expect(body.safeParse({ provider: "apple", id_token: TOKEN, nonce: 1234567890123456789 }).success).toBe(false)
    expect(body.safeParse({ provider: "apple", id_token: TOKEN, nonce: "raw-nonce-0123456789" }).success).toBe(true)
  })
  it("keeps the nonce optional for Google and phone", () => {
    expect(body.safeParse({ provider: "google", id_token: TOKEN }).success).toBe(true)
    expect(body.safeParse({ provider: "phone", id_token: TOKEN }).success).toBe(true)
  })
})
