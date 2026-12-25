import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import fs from "fs"
import path from "path"
import "../capabilities"
import { listCapabilities } from "../registry"

void NO_PLANS

/**
 * Registry-wide security ratchets for what an AI assistant (ChatGPT, Claude, any MCP client) can reach. They read the
 * real capability registry (no database, no network). Each list below is a REVIEWED allowance: a new capability that
 * matches a pattern and is not in the list fails the test, so someone must decide (gate it, or add it here with a reason).
 */
const caps = () => listCapabilities() as any[]
const gated = (c: any) => c.action === "sensitive" || !!c.humanApproval || !!c.apiClientApproval || !!c.humanOnly

const MONEY = /(^|[._])(payments?|refund|payout|reverse|void|vat|invoice|expenses?|purchases?|bank|budget|assets?|quotation|credit|settle|price|prices)([._]|$)/
const DESTRUCTIVE = /(^|[._])(delete|remove|cancel|unpublish|publish|rollback|discard|set_status|bulk|no_show|suspend|reverse|void|refund|revoke)([._]|$)/

/** Destructive-named writes that an assistant may run directly (reversible, draft-only or low impact), reviewed 2026-12-25. */
const DIRECT_DESTRUCTIVE_ALLOWED = [
  "inventory.levels.bulk_set", // previewable with dry_run; stock counts, audited
  "website.discard_draft", "website.schedule.cancel", // drafts and schedules only; publishing is an approval
  "marketplace.vendors.set_status", "bookings.exceptions.remove", "bookings.no_show", "participation.listings.unpublish",
  "media.delete", "calendar.events.delete", "support.drafts.discard",
]
/** Capabilities without a business: reviewed list; each is merchant-scoped by the pipeline (ADR 0015). */
const GLOBAL_ALLOWED = ["platform.capabilities", "platform.whoami", "tenants.list", "jobs.status", "platform.guest_checkout_audit", "website.schema", "reports.compare_businesses", "participation.marketplaces.list", "website.generation_schema"]

describe("registry: what an assistant can do without a person", () => {
  it("no money-named write runs without a person's approval", () => {
    const direct = caps().filter((c) => c.action !== "read" && MONEY.test(c.name) && !gated(c)).map((c) => c.name)
    expect(direct).toEqual([])
  })

  it("destructive-named writes are approvals, except the reviewed list", () => {
    const direct = caps().filter((c) => c.action !== "read" && DESTRUCTIVE.test(c.name) && !gated(c)).map((c) => c.name).sort()
    expect(direct).toEqual([...DIRECT_DESTRUCTIVE_ALLOWED].sort())
  })

  it("every approve, decide or reject capability is a proposal for assistants (approval) or human-only", () => {
    const deciders = caps().filter((c) => /approv|decid|reject/.test(c.name) && c.action !== "read" && !["approvals.revise", "bookings.approve"].includes(c.name)) // revise: an assistant sends back its OWN proposal (new pending approval; approvals-request-changes.spec.ts). bookings.approve: accepting a booking request is an ordinary operation, no money moves (reviewed 2026-12-25, OPTIONAL: consider an approval for assistants)
    expect(deciders.length).toBeGreaterThan(0)
    for (const c of deciders) expect({ name: c.name, ok: gated(c) }).toEqual({ name: c.name, ok: true })
  })

  it("assistants can read and send back approvals but no capability decides or executes one", () => {
    const names = caps().map((c) => c.name)
    expect(names.filter((n) => /^approvals\./.test(n)).sort()).toEqual(["approvals.list", "approvals.revise"])
  })

  it("capabilities without a business are the reviewed list; every other capability names its business", () => {
    expect(caps().filter((c) => !c.tenantScoped).map((c) => c.name).sort()).toEqual([...GLOBAL_ALLOWED].sort())
  })

  it("every tenant-scoped capability has a minimum role and a scope", () => {
    for (const c of caps().filter((x) => x.tenantScoped)) expect({ n: c.name, role: !!c.minRole, scope: !!c.scope }).toEqual({ n: c.name, role: true, scope: true })
  })

  it("sensitive capabilities carry a write or sensitive scope", () => {
    for (const c of caps().filter((x) => x.action === "sensitive")) expect({ n: c.name, scope: String(c.scope) }).toEqual({ n: c.name, scope: expect.stringMatching(/:(write|sensitive)$/) })
  })
})

describe("registry: untrusted content marking", () => {
  /** Reads that return text typed by customers, shoppers, vendors or other outsiders must be flagged. */
  const CUSTOMER_TEXT = ["orders.list", "orders.get", "customers.list", "customers.get", "customers.search", "support.conversations.list", "support.conversations.get", "catalog.products.get", "catalog.products.search", "orders.customer_requests.list", "orders.customer_requests.get", "finance.invoices.get", "finance.invoices.list"]
  it("reads of customer-authored text are flagged returnsUntrustedContent", () => {
    for (const n of CUSTOMER_TEXT) {
      const c = caps().find((x) => x.name === n)
      expect({ n, listed: !!c }).toEqual({ n, listed: true }) // a rename must update this list, never drop coverage
      expect({ n, flagged: !!c?.returnsUntrustedContent }).toEqual({ n, flagged: true })
    }
  })

  it("the pipeline adds the notice to the result of every flagged capability", () => {
    const src = fs.readFileSync(path.join(__dirname, "../pipeline.ts"), "utf8")
    expect(src).toMatch(/returnsUntrustedContent \? \{ untrusted_content: true, notice: UNTRUSTED_NOTICE \}/)
  })

  // Finding MCP-SEC-09b (reads of staff-, vendor- or caller-authored free text were not flagged): fixed on main by #465
  // (87f19e00c0 "honest tool hints, output schema..."), which marked these capabilities. Now a regression guard.
  it("reads that return free text authored by staff or recorded from callers are flagged too", () => {
    const SHOULD = ["bookings.staff.list", "operations.audit_log", "operations.failed", "promotions.list", "website.versions.list", "support.settings.get"]
    for (const n of SHOULD) expect({ n, flagged: !!caps().find((x) => x.name === n)?.returnsUntrustedContent }).toEqual({ n, flagged: true })
  })
})
