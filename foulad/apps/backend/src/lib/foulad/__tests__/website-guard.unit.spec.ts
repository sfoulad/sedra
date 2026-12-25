import { Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { FONTS, LEGAL_LINKS, ensureLegalLinks, fontIssues, hrefIssues, legalContinuityIssues, scanWholeConfig, stripProfileTokens } from "../website-guard"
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
    expect(fontIssues({ font_latin: "Legacy Font" }, { font_latin: "Legacy Font" })).toEqual([])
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

describe("links and tokens", () => {
  it("refuses protocol-relative and backslash links for everyone, keeps paths, https, mailto and tel", () => {
    for (const h of ["//evil.example", "/\\evil.example", "\\\\evil", "/ /evil"]) expect(hrefIssues({ a: [{ href: h }] })).toHaveLength(1)
    for (const h of ["/products", "/#contact", "https://x.example/a", "mailto:a@b.co", "tel:+97312345678"]) expect(hrefIssues({ href: h })).toEqual([])
  })
  it("only the approved profile tokens may use {{ }}; every other template syntax is still refused", () => {
    expect(scanUnsafe(stripProfileTokens({ en: "Welcome to {{trading_name}} - {{ contact_phone }}" }))).toEqual([])
    expect(scanUnsafe(stripProfileTokens({ en: "{{ constructor }}" })).map((x) => x.code)).toEqual(["unsafe_template"])
    expect(scanUnsafe(stripProfileTokens({ en: "{{trading_name}} ${x}" })).map((x) => x.code)).toEqual(["unsafe_template"])
  })
  it("scans a whole configuration beyond the 64 KB patch cap, section by section", () => {
    const big = { home: { sections: Array.from({ length: 30 }, () => ({ type: "text", body: { en: "x".repeat(4900) } })) }, announcement: { en: "<script>x</script>" } }
    expect(scanUnsafe(big).map((x) => x.code)).toEqual(["too_large"])
    expect(scanWholeConfig(big).map((x) => x.code)).toEqual(["unsafe_markup"])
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
    const pub = { navigation: { footer: [{ label: { en: "Returns policy" }, href: "/pages/returns" }, { label: { en: "Our story" }, href: "/about" }] }, pages: [{ slug: "refund-policy" }] }
    expect(legalContinuityIssues(pub, { navigation: { footer: [] }, pages: [] }).map((x) => x.code)).toEqual(["mandatory_component_removed", "mandatory_component_removed"])
    expect(legalContinuityIssues(pub, { navigation: { footer: [{ label: { en: "Refunds" }, href: "/refunds-new" }] }, pages: [{ slug: "refund-policy" }] })).toEqual([])
    expect(legalContinuityIssues(null, { navigation: { footer: [] } })).toEqual([])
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
