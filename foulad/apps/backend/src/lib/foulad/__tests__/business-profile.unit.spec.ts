jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { BUSINESS_MODULE } from "../../../modules/business"
import { TENANT_MODULE } from "../../../modules/tenant"
import { WEBSITE_MODULE } from "../../../modules/website"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { ProfilePatch, applyProfile, assertMayChange, resolveProfile, resolveTokens, toPublic, touched, touchesLegal, touchesPublic } from "../business-profile"
import "../capabilities"
import { getCapability, describeCapability } from "../registry"
import { DEVICE_TOOL_CAPABILITIES, DEVICE_TOOL_FORBIDDEN } from "../apple-fm/device-tools"
import { ROUTE_COVERAGE } from "../mcp-coverage"

/**
 * Central business profile (unit, fakes): input rules, who may change what, read-time precedence and verification
 * status, the public subset, legal-page tokens and the storefront merge. Postgres behaviour (writes, approvals, audit,
 * tenant isolation, verification hook) is in integration-tests/http/business-profile.spec.ts.
 */
type Fake = { row?: any; tenant?: any; verification?: any; site?: any; approval?: any; member?: any }
function container(f: Fake) {
  const mods: Record<string, any> = {
    [BUSINESS_MODULE]: { listBusinessProfiles: async () => (f.row ? [f.row] : []) },
    [TENANT_MODULE]: { retrieveTenant: async () => f.tenant ?? { id: "ten_1", name: "Qa Shop", settings: { name_ar: "متجر" }, industry: null }, listTenantMembers: async () => (f.member ? [f.member] : []) },
    [ONBOARDING_MODULE]: { listBusinessVerifications: async () => (f.verification ? [f.verification] : []) },
    [WEBSITE_MODULE]: { listWebsites: async () => (f.site ? [{ id: "web_1", published: f.site }] : []) },
    [AGENT_GOVERNANCE_MODULE]: { listApprovalRequests: async () => (f.approval ? [f.approval] : []) },
  }
  return { resolve: (k: string) => mods[k] }
}
const user = (role: string) => ({ type: "user" as const, id: "user_1", scopes: "*" as const, platformAdmin: false, memberships: { ten_1: role as any } })
const ai = (role = "manager") => ({ type: "api_client" as const, id: "apic_1", scopes: ["storefront:write" as const], platformAdmin: false, memberships: { ten_1: role as any } })

describe("business profile: input", () => {
  it("accepts the earlier { industry } body unchanged and partial updates; refuses an empty patch and unknown keys", () => {
    expect(ProfilePatch.safeParse({ industry: null }).success).toBe(true)
    expect(ProfilePatch.safeParse({ contact: { email: "Hello@Shop.example" } }).success).toBe(true)
    expect(ProfilePatch.safeParse({}).success).toBe(false)
    expect(ProfilePatch.safeParse({ contact: {} }).success).toBe(false)
    expect(ProfilePatch.safeParse({ verified: true }).success).toBe(false)
    expect(ProfilePatch.safeParse({ legal_name: { en: "X" }, status: "verified" }).success).toBe(false)
  })
  it("validates formats: phone, email, CR number, https social links, media asset ids", () => {
    expect(ProfilePatch.safeParse({ contact: { phone: "+973 1700 0000" } }).success).toBe(true)
    expect(ProfilePatch.safeParse({ contact: { phone: "call me" } }).success).toBe(false)
    expect(ProfilePatch.safeParse({ contact: { email: "nope" } }).success).toBe(false)
    expect(ProfilePatch.safeParse({ cr_number: "12345-1" }).success).toBe(true)
    expect(ProfilePatch.safeParse({ cr_number: "12 34" }).success).toBe(false)
    expect(ProfilePatch.safeParse({ social: [{ network: "instagram", url: "http://x.example" }] }).success).toBe(false)
    expect(ProfilePatch.safeParse({ logo: { asset_id: "https://evil.example/logo.png" } }).success).toBe(false)
    expect(ProfilePatch.safeParse({ logo: { asset_id: "med_01ABC" } }).success).toBe(true)
    expect(ProfilePatch.safeParse({ trading_name: {} }).success).toBe(false)
  })
  it("classifies fields: legal identity vs public identity", () => {
    expect(touched({ contact: { phone: "+97317000000", email: undefined }, legal_name: null })).toEqual(["contact.phone", "legal_name"])
    expect(touchesLegal({ cr_number: "1" })).toBe(true)
    expect(touchesLegal({ contact: { phone: "+97317000000" } })).toBe(false)
    expect(touchesPublic({ logo: null })).toBe(true)
    expect(touchesPublic({ industry: null })).toBe(false)
  })
})

describe("business profile: who may change what", () => {
  const c = (f: Fake = {}) => container(f)
  const a = (actor: any, approvalId: string | null = null) => ({ actor, channel: "app", approvalId })
  it("people: managers change public identity; legal identity and industry are owner-only", async () => {
    await expect(assertMayChange(c(), "ten_1", a(user("manager")), { contact: { phone: "+97317000000" } })).resolves.toBeTruthy()
    await expect(assertMayChange(c(), "ten_1", a(user("manager")), { legal_name: { en: "X W.L.L." } })).rejects.toMatchObject({ details: { reason: "owner_only" } })
    await expect(assertMayChange(c(), "ten_1", a(user("manager")), { industry: null })).rejects.toMatchObject({ details: { reason: "owner_only" } })
    await expect(assertMayChange(c(), "ten_1", a(user("owner")), { legal_name: { en: "X W.L.L." }, cr_number: "1" })).resolves.toBeTruthy()
  })
  it("numerals (digits on Arabic pages): latin or arab or null; owner-only; not a public or legal field", async () => {
    expect(ProfilePatch.safeParse({ numerals: "arab" }).success).toBe(true)
    expect(ProfilePatch.safeParse({ numerals: null }).success).toBe(true)
    expect(ProfilePatch.safeParse({ numerals: "persian" }).success).toBe(false)
    expect(touchesPublic({ numerals: "arab" })).toBe(false)
    expect(touchesLegal({ numerals: "arab" })).toBe(false)
    await expect(assertMayChange(c(), "ten_1", a(user("manager")), { numerals: "arab" })).rejects.toMatchObject({ details: { reason: "owner_only" } })
    await expect(assertMayChange(c(), "ten_1", a(user("owner")), { numerals: "arab" })).resolves.toBeTruthy()
  })
  it("assistants: public and legal fields only through an approved proposal; legal identity approved by the owner", async () => {
    await expect(assertMayChange(c(), "ten_1", a(ai()), { contact: { phone: "+97317000000" } })).rejects.toMatchObject({ details: { reason: "approval_required" } })
    const approval = { id: "apr_1", decided_by: "user_m" }
    await expect(assertMayChange(c({ approval, member: { role: "manager" } }), "ten_1", a(ai(), "apr_1"), { contact: { phone: "+97317000000" } })).resolves.toMatchObject({ approvedBy: "user_m" })
    await expect(assertMayChange(c({ approval, member: { role: "manager" } }), "ten_1", a(ai(), "apr_1"), { cr_number: "1" })).rejects.toMatchObject({ details: { reason: "owner_approval_required" } })
    await expect(assertMayChange(c({ approval: { id: "apr_1", decided_by: "user_o" }, member: { role: "owner" } }), "ten_1", a(ai(), "apr_1"), { cr_number: "1" })).resolves.toMatchObject({ approvedBy: "user_o" })
    // industry keeps its earlier rule: an owner-level credential sets it directly; others are refused.
    await expect(assertMayChange(c(), "ten_1", a(ai("owner")), { industry: null })).resolves.toBeTruthy()
    await expect(assertMayChange(c(), "ten_1", a(ai("manager")), { industry: null })).rejects.toMatchObject({ details: { reason: "owner_only" } })
  })
  it("registry: get is a viewer read (platform:read); update is manager+, assistants' public/legal changes need approval", async () => {
    const get = getCapability("business.profile.get")!
    expect(describeCapability(get)).toMatchObject({ action: "read", scope: "platform:read", min_role: "viewer", tenant_scoped: true, returns_untrusted_content: true })
    const up = getCapability("business.profile.update")!
    expect(describeCapability(up)).toMatchObject({ action: "write", min_role: "manager", supports_dry_run: true })
    expect(up.humanOnly).toBeFalsy()
    expect(await up.apiClientApproval!.when({} as any, { contact: { email: "a@b.example" } })).toBe(true)
    expect(await up.apiClientApproval!.when({} as any, { cr_number: "1" })).toBe(true)
    expect(await up.apiClientApproval!.when({} as any, { industry: null })).toBe(false)
    expect(ROUTE_COVERAGE["GET profile"]).toEqual({ capability: "business.profile.get" })
    expect(ROUTE_COVERAGE["POST profile"]).toEqual({ capability: "business.profile.update" })
  })
  it("the on-device model may read the profile (business-public; read-only, not a forbidden domain)", () => {
    expect(DEVICE_TOOL_CAPABILITIES).toContain("business.profile.get")
    expect(DEVICE_TOOL_FORBIDDEN.test("business.profile.get")).toBe(false)
  })
})

describe("business profile: resolution and verification status", () => {
  const verifiedRow = { id: "bv_1", status: "verified", legal_name_en: "Qa Shop W.L.L.", legal_name_ar: "متجر ذ.م.م", legal_entity_type: "wll", registration_number: "12345", branch_number: "1", verified_at: new Date("2026-11-01"), last_verified_at: new Date("2026-11-02") }
  it("empty profile: missing legal fields, trading name from the business name, contact from the website (fallback)", async () => {
    const r = await resolveProfile(container({ site: { contact: { phone: "+97311111111" }, social: [{ network: "x", url: "https://x.com/qa" }] } }) as any, "ten_1")
    expect(r.legal_name).toEqual({ value: null, status: "missing", source: null })
    expect(r.trading_name).toMatchObject({ value: { en: "Qa Shop", ar: "متجر" }, source: "business_name", status: "unverified" })
    expect(r.contact.phone).toMatchObject({ value: "+97311111111", source: "website" })
    expect(r.social.value).toEqual([{ network: "x", url: "https://x.com/qa" }])
    expect(r.verification).toMatchObject({ status: "not_started", verified: false })
  })
  it("trading name: profile value, else the website's store name, else the business name", async () => {
    const site = { branding: { store_name: { en: "Site Name" } } }
    expect((await resolveProfile(container({ site }) as any, "ten_1")).trading_name).toMatchObject({ value: { en: "Site Name" }, source: "website" })
    expect((await resolveProfile(container({ site, row: { trading_name_en: "Profile Name" } }) as any, "ten_1")).trading_name).toMatchObject({ value: { en: "Profile Name" }, source: "merchant" })
  })
  it("merchant-entered values are unverified with their provenance and win over the website's own values", async () => {
    const row = { legal_name_en: "Typed W.L.L.", cr_number: "999", contact_phone: "+97322222222", provenance: { cr_number: { source: "merchant", updated_at: "2026-12-01T00:00:00.000Z" } } }
    const r = await resolveProfile(container({ row, site: { contact: { phone: "+97311111111" } } }) as any, "ten_1")
    expect(r.cr_number).toEqual({ value: "999", status: "unverified", source: "merchant", updated_at: "2026-12-01T00:00:00.000Z" })
    expect(r.legal_name).toMatchObject({ value: { en: "Typed W.L.L." }, status: "unverified" })
    expect(r.contact.phone.value).toBe("+97322222222")
  })
  it("verified only from business verification; a differing merchant entry is reported but never wins", async () => {
    const row = { cr_number: "999", verified_identity: { legal_name_en: "Qa Shop W.L.L.", legal_name_ar: null, legal_entity_type: "wll", cr_number: "12345", cr_branch: "1", verified_at: "2026-11-02T00:00:00.000Z", source: "business_verification" } }
    const r = await resolveProfile(container({ row, verification: verifiedRow }) as any, "ten_1")
    expect(r.cr_number).toEqual({ value: "12345", status: "verified", source: "business_verification", verified_at: "2026-11-02T00:00:00.000Z", unverified_value: "999" })
    expect(r.legal_name).toMatchObject({ value: { en: "Qa Shop W.L.L." }, status: "verified" })
    // An edit to the verification details after approval (not re-verified) does not change the verified snapshot.
    const edited = await resolveProfile(container({ row, verification: { ...verifiedRow, status: "expiring_soon", registration_number: "55555" } }) as any, "ten_1")
    expect(edited.cr_number.value).toBe("12345")
  })
  it("businesses verified before the profile existed: the current verification is used; lapsed when it is no longer current", async () => {
    const legacy = await resolveProfile(container({ verification: verifiedRow }) as any, "ten_1")
    expect(legacy.legal_name).toMatchObject({ value: { en: "Qa Shop W.L.L.", ar: "متجر ذ.م.م" }, status: "verified", source: "business_verification" })
    const row = { verified_identity: { legal_name_en: "Qa Shop W.L.L.", cr_number: "12345", verified_at: "2026-11-02T00:00:00.000Z" } }
    const lapsed = await resolveProfile(container({ row, verification: { ...verifiedRow, status: "expired" } }) as any, "ten_1")
    expect(lapsed.cr_number).toMatchObject({ value: "12345", status: "lapsed" })
    const notYet = await resolveProfile(container({ verification: { ...verifiedRow, status: "submitted" } }) as any, "ten_1")
    expect(notYet.cr_number.status).toBe("missing")
  })
})

describe("business profile: storefront, legal pages and receipts", () => {
  const pub = toPublic({
    trading_name: { value: { en: "Qa Shop", ar: "متجر" } }, legal_name: { value: { en: "Qa Shop W.L.L.", ar: "متجر ذ.م.م" }, status: "verified" },
    legal_entity_type: { value: "wll" }, cr_number: { value: "12345", status: "verified" }, cr_branch: { value: null }, registered_address: { value: null },
    contact: { phone: { value: "+97322222222" }, whatsapp: { value: null }, email: { value: "hello@qa.example" }, address: { value: null } },
    opening_hours: { value: { en: "9-5" } }, logo: { value: { asset_id: "med_1", url: "https://media.sedra.one/l.png" } }, favicon: { value: null }, social: { value: null },
  } as any)
  it("public subset: plain values, verified flag, no provenance", () => {
    expect(pub).toMatchObject({ legal_identity_verified: true, cr_number: "12345", logo_url: "https://media.sedra.one/l.png", social: [], contact: { phone: "+97322222222", email: "hello@qa.example", opening_hours: { en: "9-5" } } })
    expect(JSON.stringify(pub)).not.toMatch(/provenance|updated_by|approval/)
  })
  it("tokens resolve per language at render; unknown or empty tokens stay visible; URLs are never rewritten", () => {
    const page = { title: { en: "Terms" }, sections: [{ type: "text", body: { en: "{{legal_name}} (CR {{cr_number}}) {{nope}} {{ cr_branch }}.", ar: "{{legal_name}} س.ت {{cr_number}}" } }, { type: "image_banner", image_url: "https://x.example/{{cr_number}}", href: "/{{legal_name}}" }] }
    const out: any = resolveTokens(page, pub)
    expect(out.sections[0].body.en).toBe("Qa Shop W.L.L. (CR 12345) {{nope}} {{ cr_branch }}.")
    expect(out.sections[0].body.ar).toBe("متجر ذ.م.م س.ت 12345")
    expect(out.sections[1]).toEqual(page.sections[1])
    expect((page.sections[0] as any).body.en).toContain("{{legal_name}}") // input never modified
  })
  it("the rendered site takes the profile's contact and logo over the website's; the stored config is untouched", () => {
    const cfg = { branding: { store_name: { en: "S" }, logo_url: "https://old.example/l.png" }, contact: { phone: "+97311111111", address: { en: "Old" } }, social: [], footer: { text: { en: "© {{trading_name}}" } }, home: { sections: [] }, pages: [] }
    const out = applyProfile(cfg, pub)
    expect(out.contact).toEqual({ phone: "+97322222222", address: { en: "Old" }, email: "hello@qa.example", opening_hours: { en: "9-5" } })
    expect(out.branding.logo_url).toBe("https://media.sedra.one/l.png")
    expect(out.branding.store_name).toEqual({ en: "Qa Shop", ar: "متجر" })
    expect(out.footer.text.en).toBe("© Qa Shop")
    expect(cfg.contact.phone).toBe("+97311111111")
    expect(applyProfile(null, pub)).toBeNull()
  })
})
