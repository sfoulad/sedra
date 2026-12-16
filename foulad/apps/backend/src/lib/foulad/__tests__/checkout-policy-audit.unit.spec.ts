/** Predeploy checkout policy audit (ADR 0016, decision 4): read-only, counts, 12-character hashes only, never fails. */
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
jest.mock("../customer-auth-status", () => ({ offeredSignInMethods: () => ({ email: false, apple: false, google: false, phone: false }) }))
jest.mock("../customer-auth", () => ({ customerHasVerifiedContact: async () => false }))
jest.mock("../onboarding/commercial-gate", () => ({ tenantsOfCart: async () => [] }))
import checkoutPolicyAudit from "../../../migration-scripts/checkout-policy-audit"
import { auditCheckoutPolicies } from "../checkout-policy-audit"
import { hashId } from "../provider-linking-audit"
// Legacy (opt-out) path: sign-in-first is the code default now (owner 2026-12-05), so these tests pin SEDRA_CUSTOMER_AUTH_V2=0.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

function container(rows: any[], fail = false) {
  const statements: string[] = []
  const logs: string[] = []
  const trx = { raw: async (sql: string) => { statements.push(sql); if (fail && /foulad_tenant/.test(sql)) throw new Error("relation \"foulad_tenant\" does not exist"); return { rows } } }
  const pg = { transaction: async (fn: any) => fn(trx) }
  const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) }
  return { c: { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? pg : logger) } as any, statements, logs }
}
const ROWS = [
  { id: "ten_SECRET_REQ", settings: { checkout: { guest_checkout: false } } },
  { id: "ten_SECRET_STR", settings: JSON.stringify({ checkout: { guest_checkout: false } }) },
  { id: "ten_GUEST", settings: { checkout: { guest_checkout: true } } },
  { id: "ten_DEFAULT", settings: {} },
]

describe("checkout policy audit (predeploy, read-only)", () => {
  it("counts stored requirements that cannot be met, logs hashed ids only, changes nothing", async () => {
    const { c, statements, logs } = container(ROWS)
    await checkoutPolicyAudit({ container: c })
    expect(statements[0]).toBe("set transaction read only")
    expect(statements.join("\n")).not.toMatch(/\b(insert|update|delete|alter|drop)\b/i)
    const out = logs.join("\n")
    expect(out).toMatch(/checkout policy audit \(read-only, nothing changed\)/)
    expect(out).not.toMatch(/SECRET|ten_/)
    const summary = JSON.parse(out.slice(out.indexOf("{")))
    expect(summary).toMatchObject({ businesses: 4, requiring_sign_in: 2, requiring_without_eligible_method: 2, requiring_without_eligible_method_hashes: [hashId("ten_SECRET_REQ"), hashId("ten_SECRET_STR")] })
  })
  const OFF = { SEDRA_CUSTOMER_AUTH_V2: "0" } // legacy path; the default is sign-in-first now
  it("with an operational method nothing is blocked; the platform default switch counts businesses without a choice", async () => {
    const live = { email: true, apple: false, google: false, phone: false }
    expect(await auditCheckoutPolicies(container(ROWS).c, live, OFF)).toMatchObject({ requiring_sign_in: 2, requiring_without_eligible_method: 0, requiring_without_eligible_method_hashes: [] })
    expect(await auditCheckoutPolicies(container(ROWS).c, { ...live, email: false }, { ...OFF, SEDRA_SIGN_IN_REQUIRED_DEFAULT: "1" })).toMatchObject({ requiring_sign_in: 3, requiring_without_eligible_method: 3 })
  })
  it("never fails a deploy: a database error is logged as skipped", async () => {
    const { c, logs } = container([], true)
    await expect(checkoutPolicyAudit({ container: c })).resolves.toBeUndefined()
    expect(logs.join("\n")).toMatch(/checkout policy audit skipped/)
  })
})
