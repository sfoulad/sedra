jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { LISTED_THOUGH_REFUSED } from "../merchant-only"
import "../capabilities"
import { ACCESS, type Access } from "../ai-connections"
import { SCOPE_INFO, presetScopes } from "../ai-authorization"
import { AREA_ORDER, areaOf, consentCoverage } from "../ai-consent-coverage"
import { DOC_ENV, accessActor } from "../mcp-coverage-doc"
import { reconcile } from "../mcp-reconcile"

/**
 * The consent page shows what a connection can do. These invariants keep it equal to the MCP tool list: every offered
 * tool is counted exactly once, under the scope that grants it, and a read scope that quietly grants changes is
 * either listed here with its explanation in the scope's text, or the build fails.
 */
const ACCESSES = Object.keys(ACCESS) as Access[]
const sum = (rows: { read: number; write: number; approval: number }[]) => rows.reduce((n, r) => n + r.read + r.write + r.approval, 0)

describe.each(ACCESSES)("consent coverage: %s", (access) => {
  const cov = consentCoverage(presetScopes(access, DOC_ENV), ACCESS[access].role, DOC_ENV)
  const r = reconcile(accessActor(access), DOC_ENV)
  // approvals.revise is not presented to a connection that holds no write scope (it has no proposal to revise).
  const presented = r.usable.filter((c) => !LISTED_THOUGH_REFUSED.has(c.name)).length - (access === "read_only" ? 1 : 0)

  it("counts every offered tool exactly once, by area and by scope", () => {
    expect(cov.tools).toBe(presented)
    expect(sum(cov.areas)).toBe(presented)
    expect(Object.values(cov.byScope).reduce((n, rows) => n + sum(rows), 0)).toBe(presented)
    for (const row of cov.areas) {
      const parts = Object.values(cov.byScope).flatMap((rows) => rows.filter((x) => x.area === row.area))
      expect(parts.reduce((n, x) => n + x.read, 0)).toBe(row.read)
      expect(parts.reduce((n, x) => n + x.write, 0)).toBe(row.write)
      expect(parts.reduce((n, x) => n + x.approval, 0)).toBe(row.approval)
    }
  })

  it("only lists scopes the access level grants, and areas the page can label", () => {
    const granted = new Set<string>(presetScopes(access, DOC_ENV))
    for (const s of Object.keys(cov.byScope)) expect(granted.has(s)).toBe(true)
    for (const row of cov.areas) expect(AREA_ORDER as readonly string[]).toContain(row.area)
    for (const c of r.registry) expect(AREA_ORDER as readonly string[]).toContain(areaOf(c.name))
  })

  it("approval counts equal the approval-gated tools", () => {
    expect(cov.areas.reduce((n, a) => n + a.approval, 0)).toBe(r.approvalGated.length)
  })
})

describe("consent coverage: no hidden grants", () => {
  it("Read only is presented as unable to change anything, and holds no payment scope", () => {
    const cov = consentCoverage(presetScopes("read_only", DOC_ENV), ACCESS.read_only.role, DOC_ENV)
    const changes = cov.areas.reduce((n, a) => n + a.write + a.approval, 0)
    expect(changes).toBe(0) // approvals.revise (own earlier proposal; none exists under Read only) is not presented as a change
    expect(presetScopes("read_only", DOC_ENV)).not.toContain("payments:sensitive")
    expect(presetScopes("assistant", DOC_ENV)).not.toContain("payments:sensitive")
  })

  // A scope named *:read that nevertheless grants a change. Each is shown on the consent page (covers) and described in the
  // scope's own text; adding one here needs that text. customers:read is an owner decision (a customers:write scope).
  const READ_SCOPES_WITH_CHANGES: Record<string, RegExp> = {
    "customers:read": /business customers/i,
    "storefront:read": /preview/i,
    "operations:read": /request for changes/,
  }
  it("a read scope that grants changes says so in its text", () => {
    const cov = consentCoverage(presetScopes("assistant", DOC_ENV), ACCESS.assistant.role, DOC_ENV)
    for (const [scope, rows] of Object.entries(cov.byScope)) {
      if (!scope.endsWith(":read") || !rows.some((x) => x.write + x.approval > 0)) continue
      expect({ scope, listed: scope in READ_SCOPES_WITH_CHANGES }).toEqual({ scope, listed: true })
      expect(SCOPE_INFO[scope as keyof typeof SCOPE_INFO].en).toMatch(READ_SCOPES_WITH_CHANGES[scope])
    }
  })

  it("every scope has English and Arabic text", () => {
    for (const s of presetScopes("assistant", DOC_ENV)) {
      expect(SCOPE_INFO[s].en.length).toBeGreaterThan(5)
      expect(SCOPE_INFO[s].ar).toMatch(/[\u0600-\u06FF]/)
    }
  })

  it("finance, purchasing, helpdesk, business memory and AI workforce are presented as their own areas", () => {
    expect(areaOf("finance.purchases.pay")).toBe("purchasing")
    expect(areaOf("finance.purchase_orders.create")).toBe("purchasing")
    expect(areaOf("finance.bank.allocate")).toBe("banking")
    expect(areaOf("finance.invoices.get")).toBe("finance")
    expect(areaOf("accounting.sync_status")).toBe("finance")
    expect(areaOf("support.conversations.list")).toBe("helpdesk")
    expect(areaOf("memory.entries.write")).toBe("business_memory")
    expect(areaOf("office.feed")).toBe("business_memory")
    expect(areaOf("workforce.runs.list")).toBe("ai_workforce")
  })
})
