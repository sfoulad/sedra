/** GET /sedra/customer/auth/providers under customer authentication v2 (D15, ADR 0019), both flag states. */
const status = {
  email: { available: true, production: true, status: "production", proves: "email" },
  apple: { available: false, production: false, status: "off", proves: "email", reason: "not_configured" },
  google: { available: false, production: false, status: "off", proves: "email", reason: "not_configured" },
  phone: { available: true, production: true, status: "production", proves: "phone" },
}
jest.mock("../customer-auth-status", () => ({
  customerAuthStatus: () => status,
  offeredSignInMethods: () => ({ email: true, apple: false, google: false, phone: true }),
}))
import { customerProviders } from "../customer-auth"

describe("customerProviders", () => {
  it("opted out (SEDRA_CUSTOMER_AUTH_V2=0): unchanged answer plus customer_auth_v2=false", () => {
    expect(customerProviders({ SEDRA_CUSTOMER_AUTH_V2: "0" })).toEqual({ email: true, apple: false, google: false, phone: true, methods: status, customer_auth_v2: false })
  })
  it("flag on: email is off for customers (boolean and detail), v2 is announced, other methods untouched", () => {
    const p: any = customerProviders({ SEDRA_CUSTOMER_AUTH_V2: "1" })
    expect(p).toMatchObject({ email: false, apple: false, google: false, phone: true, customer_auth_v2: true })
    expect(p.methods.email).toEqual({ available: false, production: false, status: "off", proves: "email", reason: "not_offered_to_customers" })
    expect(p.methods.phone).toEqual(status.phone)
  })
})
