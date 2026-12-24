import fs from "fs"
import path from "path"
import { CREDENTIAL_CLASSES, ERASED_KEYS, ERASED_RECORDS, RETAINED_KEYS, RETAINED_RECORDS } from "../account-deletion-policy"
import { SOLE_OWNER_MESSAGES, soleOwnerError } from "../profile"

const SRC = path.resolve(__dirname, "../../..")
const DOCS = path.resolve(SRC, "../../../docs")
const read = (...p: string[]) => fs.readFileSync(path.join(...p), "utf8")

describe("account deletion policy: one source for the preview, the docs and the App Review note", () => {
  const doc = read(DOCS, "account-deletion.md")

  it("every retained and erased key appears in docs/account-deletion.md (so the docs and the preview cannot drift)", () => {
    for (const k of [...RETAINED_KEYS, ...ERASED_KEYS]) expect(doc).toContain(`\`${k}\``)
  })
  it("every retained key appears in docs/privacy-retention.md and the App Review note", () => {
    const privacy = read(DOCS, "privacy-retention.md")
    const review = read(DOCS, "app-review-account-deletion.md")
    for (const k of RETAINED_KEYS) { expect(privacy).toContain(`\`${k}\``); expect(review).toContain(`\`${k}\``) }
  })
  it("texts exist in English and Arabic and never claim that all personal data is removed", () => {
    for (const r of [...RETAINED_RECORDS, ...ERASED_RECORDS]) {
      expect(r.en.length).toBeGreaterThan(20)
      expect(r.ar).toMatch(/[\u0600-\u06FF]/)
      expect(`${r.en} ${r.ar}`).not.toMatch(/all (of )?your (personal )?data|all personal data|every personal/i)
    }
    expect(new Set(RETAINED_KEYS).size).toBe(RETAINED_KEYS.length)
  })
  it("every credential type that records a creator or authoriser is classified (api client kinds, sessions, devices, act-as)", () => {
    const model = read(SRC, "modules/tenant/models/api-client.ts")
    const kinds = /model\.enum\(\[([^\]]+)\]\)/.exec(model)![1].split(",").map((x) => x.trim().replace(/"/g, ""))
    const types = CREDENTIAL_CLASSES.map((c) => c.type)
    expect(kinds.sort()).toEqual(["ai_assistant", "gateway", "integration"])
    expect(types).toEqual(expect.arrayContaining(["ai_assistant_connection", "integration_api_client", "gateway_api_client", "app_session", "push_device", "act_as_grant", "sign_in_method"]))
    // business integrations stay active, personal credentials are revoked, the ambiguous raw AI key keeps the strict rule
    const by = (t: string) => CREDENTIAL_CLASSES.find((c) => c.type === t)!
    expect([by("integration_api_client").action, by("gateway_api_client").action, by("ai_assistant_connection").action, by("app_session").action, by("ai_assistant_api_key").action]).toEqual(["stays_active", "stays_active", "revoked", "revoked", "kept_strict"])
  })
  it("the completion job can never delete a shopper account: no honour flag, no eraseCustomer, in its source", () => {
    const job = read(SRC, "lib/foulad/complete-account-deletions.ts") + read(SRC, "jobs/complete-account-deletions.ts")
    expect(job).not.toMatch(/honourShopperChoice|eraseCustomer|delete_shopper_account/)
    const profile = read(SRC, "lib/foulad/profile.ts")
    const callers = profile.match(/honourShopperChoice: true/g) ?? []
    expect(callers).toHaveLength(1)
    expect(/finishAccountDeletion\(c, actor\.id, actor, \{ honourShopperChoice: true \}\)/.test(profile)).toBe(true)
  })
  it("the shopper erasure takes its customer only from the user's own link, never from a request", () => {
    const route = read(SRC, "api/foulad/app/me/delete-request/route.ts")
    expect(route).toContain(".strict()")
    expect(route).not.toMatch(/customer_id/)
  })
})

describe("sole_owner refusal kinds", () => {
  const D = (e: any) => e.details
  it("business only", () => {
    const e = soleOwnerError({ tenantIds: ["t1"], vendorIds: [], businessSeatIds: ["t1"], vendorSeatIds: [] })
    expect([D(e).kind, D(e).reason, D(e).tenant_ids, D(e).vendor_ids]).toEqual(["business", "sole_owner", ["t1"], undefined])
    expect(e.message).toBe(SOLE_OWNER_MESSAGES.business.en)
    expect(e.userMessage).toEqual(SOLE_OWNER_MESSAGES.business)
  })
  it("vendor only: the marketplace tenant id stays in tenant_ids but the message is about a seller shop", () => {
    const e = soleOwnerError({ tenantIds: ["mk"], vendorIds: ["v1"], businessSeatIds: [], vendorSeatIds: ["v1"] })
    expect([D(e).kind, D(e).tenant_ids, D(e).vendor_ids, D(e).reasons]).toEqual(["vendor", ["mk"], ["v1"], [{ kind: "vendor", id: "v1" }]])
    expect(e.message).toMatch(/seller shop/)
    expect(e.message).not.toMatch(/only owner of a business/)
  })
  it("mixed", () => {
    const e = soleOwnerError({ tenantIds: ["t1", "mk"], vendorIds: ["v1"], businessSeatIds: ["t1"], vendorSeatIds: ["v1"] })
    expect(D(e).kind).toBe("business_and_vendor")
    expect(D(e).reasons).toEqual([{ kind: "business", id: "t1" }, { kind: "vendor", id: "v1" }])
  })
  it("every message tells the person what to do (add another owner or close or transfer)", () => {
    for (const m of Object.values(SOLE_OWNER_MESSAGES)) { expect(m.en).toMatch(/another owner/); expect(m.en).toMatch(/close or transfer/); expect(m.ar).toMatch(/[\u0600-\u06FF]/) }
  })
})
