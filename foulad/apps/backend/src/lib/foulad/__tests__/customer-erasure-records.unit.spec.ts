/**
 * Closing or deleting a customer account (customers.eraseCustomer, also used by the 24 month inactivity closure) keeps
 * the transaction records: it never touches the order, payment, cart or booking tables or modules (owner 2026-12-02).
 */
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
jest.mock("@medusajs/medusa/core-flows", () => ({ createCustomersWorkflow: () => ({ run: async () => ({ result: [] }) }) }))
jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../media-library", () => ({ ingestImage: jest.fn() }))
jest.mock("../admin-audit", () => ({ audit: jest.fn(async () => undefined), auditInTransaction: jest.fn(async () => undefined) }))
import { eraseCustomer } from "../customers"
import { PROTECTED_TRANSACTION_TABLES } from "../customer-lifecycle"

describe("account erasure keeps transaction records", () => {
  it("closing an account (the customer's own erasure) touches no order, payment or cart table and keeps the records", async () => {
    const sql: string[] = []
    const touched: string[] = []
    const c: any = { resolve: (k: string) => {
      if (k === ContainerRegistrationKeys.PG_CONNECTION) { const raw = async (q: string) => { sql.push(q); return { rows: [] } }; return { raw, transaction: async (fn: any) => fn({ raw }) } }
      if (k === Modules.AUTH) return { listAuthIdentities: async () => [], deleteAuthIdentities: async () => undefined }
      if (k === Modules.CUSTOMER) return { listCustomers: async () => [], listCustomerAddresses: async () => [{ id: "addr1" }], deleteCustomerAddresses: async () => undefined, updateCustomers: async (_id: string, d: any) => { touched.push(JSON.stringify(Object.keys(d))) } }
      if (k === Modules.ORDER || k === Modules.PAYMENT || k === Modules.CART) throw new Error(`erasure touched ${String(k)}`)
      if (String(k).includes("tenant")) return { listCustomerRelationships: async () => [], updateCustomerRelationships: async () => undefined }
      return { createAuditLogs: async () => undefined }
    } }
    const out: any = await eraseCustomer(c, "cus_1", "DELETE").catch((e: any) => ({ error: String(e?.message) }))
    expect(out.error).toBeUndefined()
    expect(out.kept).toEqual(["orders", "reservations"])
    for (const q of sql) for (const t of PROTECTED_TRANSACTION_TABLES) expect(new RegExp(`(delete\\s+from|update|insert\\s+into)\\s+"?${t}"?\\b`, "i").test(q)).toBe(false)
  })
})
