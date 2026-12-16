import * as fs from "fs"
import * as path from "path"

/**
 * Tenant isolation standard (docs/tenant-isolation.md): every business-scoped app route resolves the business through a
 * central guard that checks the caller's CURRENT membership and permission. A new route without one fails this test.
 */
const API = path.resolve(__dirname, "../../../api/foulad/app")
const routes = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? routes(p) : e.name === "route.ts" ? [p] : []
  })

// Central guards: tenantFor/resolveTenant+permission, the capability pipeline (invoke/runCap/invokeForApp, which checks
// membership, role, permission and scope), and helpers that call tenantFor or require a membership themselves.
const GUARD = /\b(tenantFor|runCap|invokeForApp|invoke|assert[A-Za-z]*In|storefrontKey|providersFor)\(|resolveTenant\([\s\S]*?(hasPermission|hasRole|tenantFor)\(/

describe("tenant isolation standard", () => {
  it("every /businesses/:tenant route goes through a central business guard", () => {
    const files = routes(path.join(API, "businesses/[tenant]"))
    expect(files.length).toBeGreaterThan(100)
    const missing = files.filter((f) => !GUARD.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(API, f))
    expect(missing).toEqual([])
  })

  it("marketplace object routes check that the object belongs to the business in the URL", () => {
    const files = routes(path.join(API, "businesses/[tenant]/marketplace")).filter((f) => /\[id\]/.test(f))
    expect(files.length).toBeGreaterThan(0)
    const missing = files.filter((f) => !/assert(Participation|Listing)In\(/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(API, f))
    expect(missing).toEqual([])
  })

  it("every inbox route applies the membership visibility rule", () => {
    const files = routes(path.join(API, "notifications"))
    expect(files.length).toBeGreaterThan(0)
    const missing = files.filter((f) => !/(inboxVisibility(Sql|Filter)|inboxWriteScope|scopedInboxSql)\(/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(API, f))
    expect(missing).toEqual([])
  })

  it("platform administration lives under /admin only: no merchant route declares platform powers", () => {
    const merchant = routes(API).filter((f) => !path.relative(API, f).startsWith("admin/"))
    const offending = merchant.filter((f) => /superAdmin:\s*true|platform:\s*true/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(API, f))
    // The generic invoke route grants platform context to platform-only capabilities only.
    expect(offending.filter((f) => f !== "invoke/[capability]/route.ts")).toEqual([])
    const admin = routes(path.join(API, "admin"))
    const unguarded = admin.filter((f) => !/superAdmin:\s*true/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(API, f))
    // Static metadata only (filter names and metric definitions), no business data.
    expect(unguarded.filter((f) => f !== "admin/finance/filters/route.ts")).toEqual([])
  })

  it("a merchant request never carries platform powers, platform administrators included", () => {
    const { withRequestContext } = require("../authz")
    const admin = { type: "user", id: "u", scopes: "*", platformAdmin: true, memberships: { t1: "owner" } }
    const merchant = withRequestContext(admin, {}, {})
    expect(merchant).toMatchObject({ platformAdmin: false, platformRole: true, context: "merchant" })
    expect(require("../authz").roleIn(merchant, "t2")).toBeNull()
    expect(withRequestContext(admin, {}, {}, { platform: true })).toMatchObject({ platformAdmin: true, context: "platform" })
    expect(withRequestContext(admin, { "x-sedra-context": "merchant" }, {}, { platform: true })).toMatchObject({ platformAdmin: false, context: "merchant" })
    expect(withRequestContext({ ...admin, platformAdmin: false }, {}, {}, { platform: true })).toMatchObject({ platformAdmin: false, context: "merchant" })
  })

  it("notification delivery validates recipients centrally and never fans out to platform administrators", () => {
    const push = fs.readFileSync(path.resolve(__dirname, "../push.ts"), "utf8")
    expect(push).toMatch(/authorizedRecipients\(/)
    const rf = push.slice(push.indexOf("export async function recipientsFor"))
    expect(rf.slice(0, rf.indexOf("\n}\n"))).not.toMatch(/PlatformAdmin/)
  })
})
