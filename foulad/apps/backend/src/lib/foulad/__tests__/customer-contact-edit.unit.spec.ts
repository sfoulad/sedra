const G: any = globalThis
G.__ccWf = jest.fn(async () => ({ result: [] }))
G.__ccScope = { hasCustomer: jest.fn(), tenantsOfCustomer: jest.fn(), customerIds: jest.fn() }
G.__ccAudit = jest.fn(async () => undefined)
jest.mock("../scope", () => ({ TenantScope: (globalThis as any).__ccScope }))
jest.mock("../customer-record-guard", () => ({ assertRecordWritable: async () => undefined }))
jest.mock("../admin-audit", () => ({ audit: (...a: any[]) => (globalThis as any).__ccAudit(...a) }))
jest.mock("../erp/master", () => ({ emitCustomerMaster: jest.fn(async () => ({ status: "skipped", reason: "disabled" })) }))
jest.mock("@medusajs/medusa/core-flows", () => ({ updateCustomersWorkflow: () => ({ run: (...a: any[]) => (globalThis as any).__ccWf(...a) }) }))
import { Modules } from "@medusajs/framework/utils"
import { updateBusinessCustomerContact } from "../customer-business"

const manager = { type: "user", id: "u1", platformAdmin: false, memberships: { ten_1: "manager" } } as any
const operator = { type: "user", id: "u2", platformAdmin: false, memberships: { ten_1: "operator" } } as any
const own = (o: any = {}) => ({ id: "cus_1", first_name: "Sara", last_name: "Ali", email: "sara@example.com", phone: "+97335550100", has_account: false, metadata: { sedra_created_by_business: "ten_1" }, ...o })

function container(cus: any, others: any[] = []) {
  const list = jest.fn(async (f: any) => (f.id === "cus_1" ? [cus] : others.filter((o) => (f.email && o.email.toLowerCase() === String(f.email.$ilike).replace(/\\([\\%_])/g, "$1").toLowerCase()) || (f.phone && ([] as any[]).concat(f.phone).includes(o.phone)))))
  const store: any = { [Modules.CUSTOMER]: { listCustomers: list } }
  G.__ccScope.hasCustomer.mockResolvedValue(true)
  G.__ccScope.tenantsOfCustomer.mockResolvedValue(["ten_1"])
  G.__ccScope.customerIds.mockResolvedValue(["cus_1", ...others.map((o) => o.id)])
  return { resolve: (k: string) => store[k] }
}
beforeEach(() => { G.__ccWf.mockClear(); G.__ccAudit.mockClear() })

describe("updateBusinessCustomerContact", () => {
  it("updates only the changed fields through the native workflow and audits field names, not values", async () => {
    const out = await updateBusinessCustomerContact(container(own()), manager, "ten_1", "cus_1", { first_name: "Sarah", phone: "+973 3555 0100", email: "Sara@Example.com" })
    expect(out).toMatchObject({ changed: true, fields: ["first_name"] })
    expect(G.__ccWf.mock.calls[0][0].input).toEqual({ selector: { id: "cus_1" }, update: { first_name: "Sarah" } })
    const a = G.__ccAudit.mock.calls[0]
    expect(a[3]).toBe("customers.contact.update")
    expect(JSON.stringify(a)).not.toContain("example.com")
    expect(JSON.stringify(a)).not.toContain("Sarah")
  })
  it("is a no-op when nothing changes", async () => {
    expect(await updateBusinessCustomerContact(container(own()), manager, "ten_1", "cus_1", { last_name: "Ali" })).toEqual({ customer_id: "cus_1", changed: false })
    expect(G.__ccWf).not.toHaveBeenCalled()
  })
  it("refuses a shopper's own account, a record another business created, and a record shared by two businesses", async () => {
    for (const cu of [own({ has_account: true }), own({ metadata: { sedra_created_by_business: "ten_2" } }), own({ metadata: {} })]) {
      await expect(updateBusinessCustomerContact(container(cu), manager, "ten_1", "cus_1", { first_name: "X" })).rejects.toMatchObject({ details: { reason: "customer_owns_identity" } })
    }
    const c = container(own()); G.__ccScope.tenantsOfCustomer.mockResolvedValue(["ten_1", "ten_2"])
    await expect(updateBusinessCustomerContact(c, manager, "ten_1", "cus_1", { first_name: "X" })).rejects.toMatchObject({ details: { reason: "customer_owns_identity" } })
    expect(G.__ccWf).not.toHaveBeenCalled()
  })
  it("is 404 for a customer of another business and 403 below manager", async () => {
    const c = container(own()); G.__ccScope.hasCustomer.mockResolvedValue(false)
    await expect(updateBusinessCustomerContact(c, manager, "ten_1", "cus_1", { first_name: "X" })).rejects.toMatchObject({ code: "not_found" })
    await expect(updateBusinessCustomerContact(container(own()), operator, "ten_1", "cus_1", { first_name: "X" })).rejects.toMatchObject({ details: { reason: "manager_required" } })
  })
  it("validates email and phone and refuses a duplicate contact in the same business", async () => {
    await expect(updateBusinessCustomerContact(container(own()), manager, "ten_1", "cus_1", { email: "not-an-email" })).rejects.toMatchObject({ details: { reason: "invalid_email" } })
    await expect(updateBusinessCustomerContact(container(own()), manager, "ten_1", "cus_1", { email: "a@customers.sedra.invalid" })).rejects.toMatchObject({ details: { reason: "invalid_email" } })
    await expect(updateBusinessCustomerContact(container(own()), manager, "ten_1", "cus_1", { phone: "abc" })).rejects.toMatchObject({ details: { reason: "invalid_phone" } })
    const c = container(own(), [{ id: "cus_2", email: "other@example.com", phone: "+97336000000" }])
    await expect(updateBusinessCustomerContact(c, manager, "ten_1", "cus_1", { email: "other@example.com" })).rejects.toMatchObject({ details: { reason: "contact_in_use" } })
    await expect(updateBusinessCustomerContact(c, manager, "ten_1", "cus_1", { phone: "+97336000000" })).rejects.toMatchObject({ details: { reason: "contact_in_use" } })
    expect(G.__ccWf).not.toHaveBeenCalled()
  })
  it("checks email AND phone when both change together, the email case-insensitively, with one generic message", async () => {
    const c = container(own(), [{ id: "cus_2", email: "other@example.com", phone: "+97336000000" }])
    const e1: any = await updateBusinessCustomerContact(c, manager, "ten_1", "cus_1", { email: "fresh@example.com", phone: "+97336000000" }).catch((x) => x)
    expect(e1.details.reason).toBe("contact_in_use")
    const e2: any = await updateBusinessCustomerContact(c, manager, "ten_1", "cus_1", { email: "OTHER@Example.com", phone: "+97337111111" }).catch((x) => x)
    expect(e2.details.reason).toBe("contact_in_use")
    expect(e1.message).toBe(e2.message)
    expect(e1.message).not.toMatch(/another|already|exists|business has/i)
    const ok = await updateBusinessCustomerContact(c, manager, "ten_1", "cus_1", { email: "fresh@example.com", phone: "+97337111111" })
    expect(ok).toMatchObject({ changed: true })
  })
  it("clearing an email that is already the placeholder is a no-op", async () => {
    const out = await updateBusinessCustomerContact(container(own({ email: "business.0123456789abcdef@customers.sedra.invalid" })), manager, "ten_1", "cus_1", { email: null })
    expect(out).toEqual({ customer_id: "cus_1", changed: false })
    expect(G.__ccWf).not.toHaveBeenCalled()
  })
  it("clearing the email keeps a reserved placeholder so the record can never collide with a person", async () => {
    await updateBusinessCustomerContact(container(own()), manager, "ten_1", "cus_1", { email: null })
    expect(G.__ccWf.mock.calls[0][0].input.update.email).toMatch(/^business\.[0-9a-f]{16}@customers\.sedra\.invalid$/)
  })
  it("stores and compares phones as digits and a leading +; a formatted spelling of the same number collides", async () => {
    const c = container(own(), [{ id: "cus_2", email: "o@example.com", phone: "+97336000000" }])
    await expect(updateBusinessCustomerContact(c, manager, "ten_1", "cus_1", { phone: "+973 3600 0000" })).rejects.toMatchObject({ details: { reason: "contact_in_use" } })
    await updateBusinessCustomerContact(container(own()), manager, "ten_1", "cus_1", { phone: "+973 (3711) 1111" })
    expect(G.__ccWf.mock.calls.at(-1)[0].input.update.phone).toBe("+97337111111")
    await expect(updateBusinessCustomerContact(container(own()), manager, "ten_1", "cus_1", { phone: "12345" })).rejects.toMatchObject({ details: { reason: "invalid_phone" } })
  })
  it("maps the customer module's duplicate_error (it names the email) to the same generic contact_in_use", async () => {
    G.__ccWf.mockRejectedValueOnce(Object.assign(new Error("Customer with email: x@y.com, has_account: false, already exists."), { __isMedusaError: true, type: "invalid_data" }))
    const e: any = await updateBusinessCustomerContact(container(own()), manager, "ten_1", "cus_1", { email: "x@y.com" }).catch((x) => x)
    expect(e.details.reason).toBe("contact_in_use")
    expect(e.message).not.toMatch(/exists|x@y\.com/)
  })
  it("maps a database uniqueness error to contact_in_use", async () => {
    G.__ccWf.mockRejectedValueOnce(Object.assign(new Error("insert failed"), { cause: { code: "23505" } }))
    await expect(updateBusinessCustomerContact(container(own()), manager, "ten_1", "cus_1", { phone: "+97337000000" })).rejects.toMatchObject({ details: { reason: "contact_in_use" } })
  })
})
