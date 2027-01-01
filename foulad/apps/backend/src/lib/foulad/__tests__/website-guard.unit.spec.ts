import { Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { FONTS, LEGAL_LINKS, contentIssues, ensureLegalLinks, fontIssues, legalIssues } from "../website-content"
import { scanUnsafe } from "../apple-fm/safety"
import { THEMES } from "../website"
import { LATEST } from "../themes"

/** Website Studio security guards (review WS-01, WS-05, WS-07 fonts, WS-08 upload replay), pure parts and the shared-store token. */
describe("fonts: a closed approved list", () => {
  it("accepts approved fonts and refuses anything else, for latin, arabic and heading", () => {
    expect(fontIssues({ font_latin: "Inter", font_arabic: "Cairo", heading_font: "Fraunces" })).toEqual([])
    const bad = fontIssues({ font_latin: 'x"};body{display:none}', font_arabic: "Inter", heading_font: "Tajawal" })
    expect(bad.map((x) => [x.pointer, x.code])).toEqual([["/branding/font_latin", "font_not_approved"], ["/branding/heading_font", "font_not_approved"], ["/branding/font_arabic", "font_not_approved"]])
  })
  it("a stored value that did not change is not blamed on the edit", () => {
    expect(fontIssues({ font_latin: "Legacy Font" }, [{ branding: { font_latin: "Legacy Font" } }])).toEqual([])
    expect(fontIssues({ font_latin: "Legacy Font" }, [{ branding: { font_latin: "Inter" } }]).map((x) => x.code)).toEqual(["font_not_approved"])
  })
  it("every font a theme default or manifest uses is approved (the list never breaks a stock theme)", () => {
    for (const t of THEMES) {
      const d: any = t.defaults
      expect(fontIssues({ font_latin: d.font_latin, font_arabic: d.font_arabic })).toEqual([])
    }
    for (const m of LATEST as any[]) expect(fontIssues({ font_latin: m.defaults?.font_latin, font_arabic: m.defaults?.font_arabic, heading_font: m.defaults?.heading_font })).toEqual([])
    expect(FONTS.latin.length).toBeGreaterThan(5)
  })
})

describe("tokens and whole-configuration scan", () => {
  // The link rule (// and backslash, userinfo, protected sign-in links) lives in website-content linkIssues; it is covered through
  // every door by the WS-01 protocol-relative and backslash cases and "legitimate manual payloads" in website-studio-security.spec.ts.
  it("only the closed list of profile tokens may use {{ }}, and only for a person; every other template syntax is refused", () => {
    expect(scanUnsafe({ en: "Welcome to {{trading_name}} - {{ contact_phone }}" }, { profileTokens: true })).toEqual([])
    for (const text of ["{{ constructor }}", "{{unknown}}", "{{ a.b }}", "{{trading_name}} ${x}", "{{trading_name_x}}"]) {
      for (const profileTokens of [true, false]) expect({ text, profileTokens, codes: scanUnsafe({ en: text }, { profileTokens }).map((x) => x.code) }).toEqual({ text, profileTokens, codes: ["unsafe_template"] })
    }
  })
  it("a protocol-relative or backslash link is refused even when it is already stored or live (not grandfathered)", async () => {
    for (const href of ["//evil.example", "/\\evil.example", "\\\\evil"]) {
      const cfg = { navigation: { header: [{ label: { en: "x" }, href }], footer: [] } }
      expect((await contentIssues({}, "ten_a", cfg, [cfg])).map((x) => x.code)).toEqual(["link_not_allowed"])
    }
    const ok = { navigation: { header: [{ label: { en: "x" }, href: "/products" }, { label: { en: "m" }, href: "mailto:a@b.co" }], footer: [] } }
    expect(await contentIssues({}, "ten_a", ok, [ok])).toEqual([])
  })
  it("no profile token for an AI client or product text: the default scan refuses even the approved tokens", () => {
    expect(scanUnsafe({ en: "{{legal_name}}" }).map((x) => x.code)).toEqual(["unsafe_template"])
  })
  it("an automated writer gets no profile tokens in a whole configuration, a person does", async () => {
    const cfg = { announcement: { en: "Welcome to {{trading_name}}" } }
    expect(await contentIssues({}, "ten_a", cfg, [])).toEqual([])
    expect((await contentIssues({}, "ten_a", cfg, [], { automated: true })).map((x) => x.code)).toEqual(["unsafe_template"])
    expect((await contentIssues({}, "ten_a", { announcement: { en: "{{unknown}}" } }, [])).map((x) => x.code)).toEqual(["unsafe_template"])
  })
  it("scans a whole configuration beyond the 64 KB patch cap", () => {
    const big = { home: { sections: Array.from({ length: 30 }, () => ({ type: "text", body: { en: "x".repeat(4900) } })) }, announcement: { en: "<script>x</script>" } }
    expect(scanUnsafe(big).map((x) => x.code)).toEqual(["too_large"])
    expect(scanUnsafe(big, { maxBytes: Infinity }).map((x) => x.code)).toEqual(["unsafe_markup"])
  })
})

describe("mandatory legal notices", () => {
  it("adds terms and privacy once, by href, in place", () => {
    const cfg: any = { navigation: { header: [], footer: [] } }
    expect(ensureLegalLinks(cfg).added).toEqual(["legal_terms", "legal_privacy"])
    expect(cfg.navigation.footer.map((x: any) => x.href)).toEqual(LEGAL_LINKS.map((l) => l.href))
    expect(ensureLegalLinks(cfg).added).toEqual([])
    const own: any = { navigation: { footer: [{ label: { en: "T" }, href: "https://www.sedra.one/terms/" }] } }
    expect(ensureLegalLinks(own).added).toEqual(["legal_privacy"])
  })
  it("reports a full footer instead of dropping a merchant link", () => {
    const cfg: any = { navigation: { footer: Array.from({ length: 19 }, (_, i) => ({ label: { en: `l${i}` }, href: `/p${i}` })) } }
    expect(ensureLegalLinks(cfg).full).toBe(true)
    expect(cfg.navigation.footer).toHaveLength(19)
  })
  it("a legal link kind the live website shows cannot disappear; a different link of the same kind is fine", () => {
    const text = [{ type: "text", body: { en: "Refunds within 14 days" } }]
    const pub = { navigation: { footer: [{ label: { en: "Returns policy" }, href: "/pages/returns" }, { label: { en: "Our story" }, href: "/about" }] }, pages: [{ slug: "refund-policy", title: { en: "Refunds" }, sections: text }] }
    expect(legalIssues({ navigation: { footer: [] }, pages: [] }, pub).map((x) => x.code)).toEqual(["protected_content", "protected_content"])
    expect(legalIssues({ navigation: { footer: [{ label: { en: "Refunds" }, href: "/refunds-new" }] }, pages: [{ slug: "refund-policy", title: { en: "Refunds" }, sections: text }] }, pub)).toEqual([])
    expect(legalIssues({ navigation: { footer: [] } }, null)).toEqual([])
  })
  it("shipping and cookie notices the live website shows are kept as well", () => {
    const pub = { navigation: { footer: [{ label: { en: "Shipping policy" }, href: "/pages/shipping" }] }, pages: [{ slug: "cookies", title: { en: "Cookies" }, sections: [{ type: "text", body: { en: "We use none" } }] }] }
    expect(legalIssues({ navigation: { footer: [] }, pages: [] }, pub).map((x) => x.code)).toEqual(["protected_content", "protected_content"])
  })
})

describe("upload token: single use across instances and restarts (WS-08)", () => {
  const cache = new Map<string, any>()
  const members: any[] = [{ role: "operator" }]
  const container: any = { resolve: (k: string) => {
    if (k === Modules.CACHE) return { get: async (key: string) => cache.get(key) ?? null, set: async (key: string, v: any) => void cache.set(key, v), invalidate: async (key: string) => void cache.delete(key) }
    if (k === TENANT_MODULE) return { listTenantMembers: async () => members }
    throw new Error(`no ${k}`)
  } }
  // Two "instances" are two containers over the same shared cache: nothing about a spent link lives in the process.
  const mk = () => ({ resolve: container.resolve })
  const lib = () => require("../media-library") as typeof import("../media-library")
  const instance = lib
  beforeEach(() => { cache.clear(); members.splice(0, members.length, { role: "operator" }) })

  it("a token spent on one instance is refused on a fresh one (second process or restart)", async () => {
    const a = instance(), b = instance(), c2 = mk(), c3 = mk()
    const { token } = a.createUploadToken("ten_1", { type: "user", id: "u1" })
    expect(await a.redeemUploadToken(container, token)).toEqual({ tenantId: "ten_1", actor: { type: "user", id: "u1" } })
    await expect(b.redeemUploadToken(c2, token)).rejects.toMatchObject({ details: { reason: "already_used" } })
    await expect(instance().redeemUploadToken(c3, token)).rejects.toMatchObject({ details: { reason: "already_used" } })
  })
  it("a person removed from the business after the link was issued cannot use it, and the link is not spent", async () => {
    const a = instance()
    const { token } = a.createUploadToken("ten_1", { type: "api_client", id: "cl_1" })
    members.splice(0, 1)
    await expect(a.redeemUploadToken(container, token)).rejects.toMatchObject({ details: { reason: "membership_revoked" } })
    members.push({ role: "viewer" })
    await expect(a.redeemUploadToken(container, token)).rejects.toMatchObject({ details: { reason: "membership_revoked" } })
    members.splice(0, 1, { role: "manager" })
    await expect(a.redeemUploadToken(container, token)).resolves.toMatchObject({ tenantId: "ten_1" })
  })
  it("tampered and expired tokens are refused", async () => {
    const a = instance()
    const { token } = a.createUploadToken("ten_1", { type: "user", id: "u1" }, -1000)
    await expect(a.redeemUploadToken(container, token)).rejects.toMatchObject({ details: { reason: "expired" } })
    await expect(a.redeemUploadToken(container, `${token}x`)).rejects.toMatchObject({ code: "unauthenticated" })
  })
})
