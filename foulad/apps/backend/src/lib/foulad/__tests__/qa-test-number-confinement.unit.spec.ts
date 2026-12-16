/**
 * #81 review (D15 QA mode): a session from a Firebase TEST number (fictional, verifies without SMS) is a QA identity. It is
 * confined to test businesses in EVERY SEDRA_CUSTOMER_AUTH_V2 mode ("1", "qa", off): the account reached with it is marked, a real
 * customer's account never takes a test number, and the marked account is refused at a real business (checkout and bookings).
 */
const created: any[] = []
jest.mock("@medusajs/medusa/core-flows", () => ({ createCustomersWorkflow: () => ({ run: async ({ input }: any) => { created.push(input.customersData[0]); return { result: [{ id: "cus_new" }] } } }) }))
jest.mock("../customer-auth", () => ({ mintCustomerToken: (_c: any, customerId: string) => ({ token: `tok_${customerId}`, token_type: "Bearer" }) }))
jest.mock("../scope", () => ({ TenantScope: {} }))
import { Modules } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { TENANT_MODULE } from "../../../modules/tenant"
import { BOOKING_MODULE } from "../../../modules/booking"
import { phoneSignIn } from "../shopper-phone/identity"
import { assertQaCustomerAllowed } from "../qa-customer"
import { QA_CUSTOMER_FLAG } from "../qa-auth"

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })

const TEST_NUMBER = "+16505550123"
const proof = (over: any = {}) => ({ e164: TEST_NUMBER, country: "US", firebase_uid: "fb_1", test_number: true, production: false, ...over })

function world(customers: Record<string, any>, methods: { entity_id: string; customer_id: string }[] = []) {
  const updates: any[] = []
  const pis = methods.map((m, i) => ({ id: `pi_${i}`, provider: "sedra_phone", entity_id: m.entity_id, auth_identity_id: `ai_${i}`, user_metadata: { phone_verified_at: new Date().toISOString() }, customer_id: m.customer_id }))
  const container = {
    updates,
    resolve: (k: string) => {
      if (k === Modules.AUTH) return {
        listProviderIdentities: async (f: any) => pis.filter((p) => p.entity_id === f.entity_id && p.provider === f.provider),
        retrieveAuthIdentity: async (id: string) => { const p = pis.find((x) => x.auth_identity_id === id)!; return { id, app_metadata: { customer_id: p.customer_id }, provider_identities: [p] } },
        listAuthIdentities: async () => [],
        updateProviderIdentities: async () => undefined,
        createAuthIdentities: async () => ({ id: "ai_new" }),
        deleteAuthIdentities: async () => undefined, deleteProviderIdentities: async () => undefined,
      }
      if (k === Modules.CUSTOMER) return {
        listCustomers: async (f: any) => (customers[f.id] ? [customers[f.id]] : []),
        retrieveCustomer: async (id: string) => customers[id],
        updateCustomers: async (id: string, d: any) => { updates.push({ id, d }); customers[id] = { ...customers[id], ...d } },
      }
      if (k === AGENT_GOVERNANCE_MODULE) return { createAuditLogs: async () => undefined }
      if (k === "logger") return { error: jest.fn() }
      throw new Error(`no ${String(k)}`)
    },
  }
  return container
}

beforeEach(() => { created.length = 0; process.env[FLAG] = "0" })
const MODES: (string | undefined)[] = [undefined, "1", "qa"]
const setMode = (m: string | undefined) => { if (m === undefined) delete process.env[FLAG]; else process.env[FLAG] = m }
const OPTS = { recycleAfterDays: 90 }

describe.each(MODES)("test-number sessions are QA identities (switch %s)", (mode) => {
  it("a new account created with a test number is marked", async () => {
    setMode(mode)
    await phoneSignIn(world({}), proof(), OPTS)
    expect(created[0].metadata[QA_CUSTOMER_FLAG]).toBe(true)
  })
  it("a real number's new account is never marked", async () => {
    setMode(mode)
    await phoneSignIn(world({}), proof({ e164: "+97336000001", country: "BH", test_number: false, production: true }), OPTS)
    expect(created[0].metadata[QA_CUSTOMER_FLAG]).toBeUndefined()
  })
  it("an existing account that signs in with a test number is marked (it was not before)", async () => {
    setMode(mode)
    const c = world({ cus_1: { id: "cus_1", metadata: { sedra_account: true } } }, [{ entity_id: TEST_NUMBER, customer_id: "cus_1" }])
    const out: any = await phoneSignIn(c, proof(), OPTS)
    expect(out.outcome).toBe("signed_in")
    expect(c.updates).toEqual([{ id: "cus_1", d: { metadata: { sedra_account: true, [QA_CUSTOMER_FLAG]: true } } }])
  })
  it("a test number is never linked to a real customer's account; a QA account may link one", async () => {
    setMode(mode)
    const real = world({ cus_real: { id: "cus_real", metadata: {} } })
    await expect(phoneSignIn(real, proof(), { ...OPTS, linkTo: "cus_real" })).rejects.toMatchObject({ details: expect.objectContaining({ reason: "test_number_real_account" }) })
    expect(real.updates).toEqual([])
    const qa = world({ cus_qa: { id: "cus_qa", metadata: { [QA_CUSTOMER_FLAG]: true } } })
    await expect(phoneSignIn(qa, proof(), { ...OPTS, linkTo: "cus_qa" })).resolves.toMatchObject({ outcome: "linked" })
  })
  it("the marked account is refused at a real business and allowed at a test business", async () => {
    setMode(mode)
    const tenants: Record<string, any> = { real: { id: "real", handle: "foulad-store", settings: {} }, test: { id: "test", handle: "qa-shop", settings: { test_business: true } } }
    const c: any = { resolve: (k: string) => {
      if (k === Modules.CUSTOMER) return { retrieveCustomer: async () => ({ id: "cus_qa", email: "phone.x@customers.sedra.invalid", metadata: { [QA_CUSTOMER_FLAG]: true } }) }
      if (k === TENANT_MODULE) return { listTenants: async ({ id }: any) => [tenants[id]] }
      if (k === BOOKING_MODULE) return {}
      throw new Error(String(k))
    } }
    await expect(assertQaCustomerAllowed(c, "cus_qa", null, "real")).rejects.toMatchObject({ details: expect.objectContaining({ reason: "qa_identity_test_businesses_only" }) })
    await expect(assertQaCustomerAllowed(c, "cus_qa", null, "test")).resolves.toBeUndefined()
  })
})
