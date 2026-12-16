/**
 * QA review of feat/benefit-server-verification (defect demonstration, expected to FAIL until fixed).
 * The inquiry POSTs the tranportal id and PASSWORD in plain XML. fetch follows redirects by default, and a 307/308
 * re-sends the same body to wherever BENEFIT's endpoint (or anything in front of it) redirects, so the credential
 * can leave BENEFIT's host. The inquiry must not follow redirects (redirect: "error" or "manual", refused).
 */
describe("QA: BENEFIT inquiry never forwards the tranportal password through a redirect", () => {
  const { inquire } = require("../gateways/benefit")
  it("sends the inquiry with redirects disabled", async () => {
    const seen: any[] = []
    ;(global as any).fetch = async (url: string, init: any = {}) => {
      seen.push({ url, redirect: init.redirect })
      return { status: 200, ok: true, text: async () => "<error_code_tag>IPAY0100263</error_code_tag>" }
    }
    await inquire({ tranportal_id: "qatranportal01", tranportal_password: "fictional-pw", resource_key: "A".repeat(32) }, "sandbox", "payses01ABC", { reference: "payses_01ABC", amount: 1 })
    expect(seen).toHaveLength(1)
    expect(["error", "manual"]).toContain(seen[0].redirect)
  })
})
