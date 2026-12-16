/** The run-once provider linking audit: read-only transaction, aggregates and 12-character hashes only, never fails. */
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import providerLinkingAudit from "../../../migration-scripts/provider-linking-audit"
import { hashId } from "../provider-linking-audit"

function container(rowsFor: (sql: string) => any[], fail = false) {
  const statements: string[] = []
  const logs: string[] = []
  const trx = { raw: async (sql: string) => { statements.push(sql); if (fail && /foulad_app_identity/.test(sql)) throw new Error("relation \"foulad_app_identity\" does not exist"); return { rows: rowsFor(sql) } } }
  const pg = { transaction: async (fn: any) => fn(trx) }
  const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) }
  return { c: { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? pg : logger) } as any, statements, logs }
}

describe("provider linking audit (predeploy, read-only)", () => {
  it("runs read-only and logs aggregates with hashed ids, never emails or raw ids", async () => {
    const { c, statements, logs } = container((sql) => {
      if (/as how,\s+exists/.test(sql)) return [{ identity_id: "aid_1", provider: "google", user_id: "user_SECRET1", how: "linked", session_link: false, owner: true, member: true, platform_admin: false }, { identity_id: "aid_2", provider: "google", user_id: "user_SKIP", how: "linked", session_link: true }]
      if (/foulad_registration_invitation/.test(sql)) return [{ id: "rinv_SECRET" }]
      if (/accepted_by = any/.test(sql)) return [{ id: "inv_SECRET", role: "owner" }]
      if (/count\(\*\)::int as n/.test(sql)) return [{ n: 2 }]
      if (/from provider_identity pi\s+join auth_identity/.test(sql)) return [{ provider: "sedra_apple", customer_id: "cus_SECRET", how: "created", guest_orders: 3 }]
      return []
    })
    await providerLinkingAudit({ container: c })
    expect(statements[0]).toBe("set transaction read only")
    expect(statements.join("\n")).not.toMatch(/\b(insert|update|delete|alter|drop)\b/i)
    const out = logs.join("\n")
    expect(out).toMatch(/read-only, nothing changed/)
    expect(out).not.toMatch(/SECRET|SKIP|@/)
    const summary = JSON.parse(out.slice(out.indexOf("{")))
    expect(summary.merchant_users).toMatchObject({ linked_by_non_authoritative_email: { google: 1, apple: 0 }, distinct_users: 1, of_which_owners: 1, user_hashes: [hashId("user_SECRET1")] })
    expect(summary.invitations).toMatchObject({ accepted_by_such_users_by_role: { owner: 1 }, pending_addressed_to_non_authoritative_emails: 2, registration_invitations_used_by_such_users: 1, registration_hashes: [hashId("rinv_SECRET")] })
    expect(summary.shoppers).toMatchObject({ created_by_non_authoritative: { google: 0, apple: 1 }, guest_orders_possibly_claimed: 3, customer_hashes: [hashId("cus_SECRET")] })
    expect(hashId("x")).toHaveLength(12)
  })
  it("never fails a deploy: a database error is logged as skipped", async () => {
    const { c, logs } = container(() => [], true)
    await expect(providerLinkingAudit({ container: c })).resolves.toBeUndefined()
    expect(logs.join("\n")).toMatch(/provider linking audit skipped/)
  })
})
