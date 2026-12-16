/** C1 (#190 review): a customer token without an auth identity cannot be revoked, so it is refused. */
import jwt from "jsonwebtoken"
import { Modules } from "@medusajs/framework/utils"
import { assertCustomerTokenCurrent } from "../customer-auth"

const bearer = (claims: Record<string, unknown>) => `Bearer ${jwt.sign(claims, "test-secret")}`
const scope = (identities: any[]) => ({ resolve: (k: string) => { if (k === Modules.AUTH) return { listAuthIdentities: async () => identities }; throw new Error("unknown " + k) } })

describe("assertCustomerTokenCurrent", () => {
  it("refuses a token with no auth_identity_id (401 unauthenticated, customer_identity_missing)", async () => {
    for (const auth of [bearer({ actor_id: "cus_1", auth_time: 100 }), bearer({ actor_id: "cus_1", auth_identity_id: 5 }), undefined, "Bearer not-a-jwt"]) {
      await expect(assertCustomerTokenCurrent(scope([]) as any, "cus_1", auth)).rejects.toMatchObject({ code: expect.anything(), details: { reason: "customer_identity_missing" } })
    }
  })

  it("passes a normal token for a current identity", async () => {
    const ai = { id: "au_1", app_metadata: {} }
    await expect(assertCustomerTokenCurrent(scope([ai]) as any, "cus_1", bearer({ actor_id: "cus_1", auth_identity_id: "au_1", auth_time: 100 }))).resolves.toBeUndefined()
  })

  it("still refuses a revoked session and an unknown identity with session_revoked", async () => {
    const t = bearer({ actor_id: "cus_1", auth_identity_id: "au_1", auth_time: 100 })
    await expect(assertCustomerTokenCurrent(scope([{ id: "au_1", app_metadata: { sedra_tokens_valid_after: 200 } }]) as any, "cus_1", t)).rejects.toMatchObject({ details: { reason: "session_revoked" } })
    await expect(assertCustomerTokenCurrent(scope([]) as any, "cus_1", t)).rejects.toMatchObject({ details: { reason: "session_revoked" } })
  })
})
