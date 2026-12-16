/**
 * A QA Apple/Google identity (sedra_qa_google / sedra_qa_apple) never proves an email to Sedra: not for claiming guest orders, account recovery,
 * or the inactive-account lifecycle, whatever its row says (even a legacy row with email_authoritative: true). Its email counts only as a verified
 * contact on test-business carts (checkout-policy.ts; see customer-auth-v2-qa-mode.unit.spec.ts). Outside a QA context there is no difference:
 * the token is an ordinary customer token, so these paths must refuse it by themselves.
 */
import jwt from "jsonwebtoken"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../media-library", () => ({ ingestImage: jest.fn() }))
jest.mock("../customers", () => ({ eraseCustomer: jest.fn() }))
jest.mock("../email", () => ({ sendEmail: jest.fn() }))
jest.mock("../onboarding/kv", () => ({ withLock: async (_c: any, _k: string, job: () => any) => job(), kvClaimOnce: async () => true, kvGet: async () => null, kvSet: async () => undefined, kvDel: async () => undefined, kvIncr: async () => 1, kvIncrLocked: async () => 1, kvCount: async () => 0 }))

import { methodEmailProven, listSignInMethods } from "../customer-auth"
import { claimGuestOrders } from "../account-center"
import { createRecoveryProof } from "../account-recovery"
import { runCustomerLifecycle } from "../customer-lifecycle"

const EMAIL = "real.person@gmail.com"
const row = (over: any = {}) => ({ id: "pi_qa", provider: "sedra_qa_google", entity_id: "g-sub", auth_identity_id: "ai_qa", app_metadata: { customer_id: "cus_qa" }, created_at: new Date(), user_metadata: { email: EMAIL, email_verified: true, email_authoritative: false, qa_email_proven: true, qa: true, ...over } })
// A legacy or hand-edited row that claims authority: still refused everywhere.
const LEGACY = row({ email_authoritative: true })
const APPLE = { ...row(), provider: "sedra_qa_apple" }

function container(rows: any[]) {
  const sql: string[] = []
  const updateOrders = jest.fn()
  const c: any = {
    resolve: (k: string) => {
      if (k === ContainerRegistrationKeys.PG_CONNECTION) return { raw: async (q: string) => { sql.push(q); if (/from auth_identity ai/.test(q)) return { rows }; if (/"order" o/.test(q)) return { rows: [{ id: "order_real" }] }; if (q.includes("sedra_closure_notice_at') is null")) return { rows: [{ id: "cus_qa", metadata: {} }] }; return { rows: [] } } }
      if (k === Modules.ORDER) return { updateOrders }
      if (k === Modules.CUSTOMER) return { listCustomers: async () => [], updateCustomers: jest.fn() }
      if (String(k).includes("governance")) return { createAuditLogs: async () => undefined }
      throw new Error(`unexpected ${String(k)}`)
    },
  }
  return { c, sql, updateOrders }
}
const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
beforeEach(() => { process.env[FLAG] = "0" })
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })

describe("a QA identity proves no email", () => {
  it.each([row(), LEGACY, APPLE])("methodEmailProven is false (%#)", (r) => {
    expect(methodEmailProven(r)).toBe(false)
  })
  it("a real Google row with the same data is proven (the QA namespace is the only difference)", () => {
    expect(methodEmailProven({ ...row(), provider: "sedra_google", user_metadata: { email: EMAIL, email_verified: true, email_authoritative: true } })).toBe(true)
  })
  it("the account's method list shows it as QA and not authoritative", async () => {
    const { c } = container([LEGACY, APPLE])
    expect((await listSignInMethods(c, "cus_qa")).map((m) => [m.label, m.email_authoritative])).toEqual([["Google (QA)", false], ["Apple (QA)", false]])
  })
  it("outside a QA context (flag off), a QA token cannot claim real guest orders: nothing is queried or moved", async () => {
    for (const r of [row(), LEGACY]) {
      const { c, sql, updateOrders } = container([r])
      expect(await claimGuestOrders(c, "cus_qa")).toMatchObject({ claimed: 0 })
      expect(sql.some((q) => /"order" o/.test(q))).toBe(false)
      expect(updateOrders).not.toHaveBeenCalled()
    }
  })
  it("with the D15 flag on as well", async () => {
    process.env[FLAG] = "1"
    const { c, updateOrders } = container([LEGACY])
    expect(await claimGuestOrders(c, "cus_qa")).toMatchObject({ claimed: 0 })
    expect(updateOrders).not.toHaveBeenCalled()
  })
  it("it cannot create an email-recovery proof", async () => {
    const { c } = container([LEGACY])
    const t = jwt.sign({ actor_id: "cus_qa", auth_identity_id: "ai_qa", auth_provider: "sedra_qa_google", auth_time: Math.floor(Date.now() / 1000) }, "k")
    await expect(createRecoveryProof(c, "cus_qa", { auth_identity_id: "ai_qa" }, `Bearer ${t}`)).rejects.toMatchObject({ details: expect.objectContaining({ reason: "proof_method_required" }) })
  })
  it("the lifecycle does not count it as a verified email: no notice, so never closed", async () => {
    const notify = jest.fn()
    const { c } = container([LEGACY])
    const out = await runCustomerLifecycle(c, { now: new Date("2026-12-02T00:00:00Z"), env: { [FLAG]: "1" }, notify })
    expect(out).toMatchObject({ noticed: 0, no_channel: 1, exempt_no_verified_email: 1 })
    expect(notify).not.toHaveBeenCalled()
  })
})
