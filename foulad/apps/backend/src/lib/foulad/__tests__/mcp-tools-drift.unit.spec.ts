jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { listCapabilities } from "../capabilities"
import { describeCapability } from "../registry"
import path from "path"

// Loaded by path at run time (not an import) so the backend tsc project does not compile the gateway's sources.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { mcpCapabilities, toMcpTool, toolName } = require(path.join(__dirname, "../../../../../mcp-gateway/src/tools.ts")) as any

/**
 * Drift between the capability registry and what the MCP gateway lists (tools/list). Runs the gateway's own
 * toMcpTool over the real registry, so a new capability, a renamed flag or a changed hint cannot silently disagree.
 */
const caps = listCapabilities()
const described = caps.map((c) => ({ cap: c, d: { ...describeCapability(c), usable: true } }))
const listed = described.filter(({ d }) => mcpCapabilities([d as any]).length === 1)

/**
 * Writes the gateway may call idempotent (set/replace semantics), reviewed by hand. A wrong idempotentHint: true is the
 * unsafe direction, so a new write only joins this list after someone checks its handler; the default is false.
 */
const REVIEWED_IDEMPOTENT_WRITES = [
  "accounting_setup_configure", "bookings_assign", "bookings_cancel_request", "bookings_check_in",
  "bookings_exceptions_remove", "bookings_locations_upsert", "bookings_no_show", "bookings_reschedule",
  "bookings_resources_upsert", "bookings_schedule_set", "bookings_services_upsert", "bookings_staff_upsert",
  "bookings_start", "business_profile_update", "calendar_events_delete", "calendar_preferences_set",
  "campaigns_cancel", "campaigns_update", "catalog_categories_update", "catalog_prices_bulk_update",
  "catalog_products_delete", "catalog_products_update", "catalog_variants_delete", "catalog_variants_update",
  "checkout_settings_set", "customers_contact_update", "customers_kind_set", "customers_notes_update", "customers_relationship_set",
  "delivery_options_delete", "delivery_options_update", "devices_config_update", "finance_bank_accounts_upsert",
  "finance_budgets_set", "finance_cost_centers_upsert", "finance_departments_upsert", "finance_expenses_delete",
  "finance_expenses_update", "finance_purchase_orders_cancel", "finance_purchase_orders_update",
  "finance_purchases_suppliers_upsert", "inventory_levels_bulk_set", "inventory_levels_set", "locations_address_set",
  "marketplace_vendors_set_commission", "marketplace_vendors_set_status", "media_delete", "media_replace_in_draft",
  "media_update", "orders_accept", "orders_cancel", "orders_customer_requests_update",
  "orders_delivery_mark_delivered", "orders_note_update", "orders_ready", "participation_listings_unpublish",
  "promotions_delete", "promotions_set_status", "promotions_update", "storefront_content_update",
  "subscription_cancel", "support_ai_set", "support_conversations_update", "support_drafts_discard",
  "support_messages_update", "support_settings_set", "website_changes_accept", "website_changes_discard", "website_discard_draft", "website_publish", "website_republish",
  "website_rollback", "website_schedule_cancel", "website_schedule_publish", "website_unpublish",
  "website_update_draft",
]

describe("MCP tools vs capability registry", () => {
  it("lists no human-only or platform-only capability", () => {
    const names = new Set(mcpCapabilities(described.map((x) => x.d as any)).map((c) => c.name))
    for (const { cap } of described) if (cap.humanOnly || cap.platformOnly) expect(names.has(cap.name)).toBe(false)
  })

  it("every listed tool has a unique valid name, a title, an output schema and all four annotations", () => {
    const seen = new Set<string>()
    for (const { d } of listed) {
      const t: any = toMcpTool(d as any)
      expect(t.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
      expect(seen.has(t.name)).toBe(false)
      seen.add(t.name)
      expect(t.name).toBe(toolName(d.name))
      expect(t.title).toBeTruthy()
      expect(t.outputSchema?.type).toBe("object")
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) expect(typeof t.annotations[k]).toBe("boolean")
    }
  })

  it("readOnlyHint is true exactly for reads; reads are never destructive and always idempotent", () => {
    for (const { cap, d } of listed) {
      const a = (toMcpTool(d as any) as any).annotations
      expect(a.readOnlyHint).toBe(cap.action === "read")
      if (cap.action === "read") expect(a).toMatchObject({ destructiveHint: false, idempotentHint: true })
    }
  })

  it("only reviewed writes carry idempotentHint true", () => {
    const got = listed.filter(({ cap }) => cap.action !== "read").map(({ d }) => toMcpTool(d as any) as any).filter((t) => t.annotations.idempotentHint).map((t) => t.name).sort()
    expect(got).toEqual([...REVIEWED_IDEMPOTENT_WRITES].sort())
  })

  it("a capability the credential cannot use (scope, role) is not listed", () => {
    const unusable = described.map((x) => ({ ...x.d, usable: false }))
    expect(mcpCapabilities(unusable as any)).toEqual([])
  })

  it("every sensitive or approval-gated capability is marked destructive (money, deletion, publication)", () => {
    for (const { cap, d } of listed) {
      if (cap.action === "sensitive" || d.requires_approval || cap.apiClientApproval) expect((toMcpTool(d as any) as any).annotations.destructiveHint).toBe(true)
    }
  })

  it("part-gated capabilities (apiClientApproval) are described as such and say so in the tool description", () => {
    const gated = listed.filter(({ cap }) => cap.apiClientApproval)
    expect(gated.length).toBeGreaterThan(0)
    for (const { cap, d } of gated) {
      expect((d as any).assistant_approval?.reason).toBe(cap.apiClientApproval!.reason)
      expect((toMcpTool(d as any) as any).description).toContain("May create an approval request")
    }
  })

  it("dry_run stays in every write's schema; the description says whether a preview exists (iff cap.preview)", () => {
    for (const { cap, d } of listed) {
      const t: any = toMcpTool(d as any)
      if (cap.action === "read") { expect(t.inputSchema.properties.dry_run).toBeUndefined(); continue }
      expect(t.inputSchema.properties.dry_run).toBeDefined()
      const preview = typeof cap.preview === "function"
      expect([cap.name, t.description.includes("Supports dry_run. Scope:") || t.description.includes("Supports dry_run.")]).toEqual([cap.name, preview])
      expect([cap.name, t.description.includes("dry_run has no preview here")]).toEqual([cap.name, !preview])
    }
  })

  it("writes require an idempotency_key; reads never do", () => {
    for (const { cap, d } of listed) {
      const t: any = toMcpTool(d as any)
      expect(!!t.inputSchema.required?.includes("idempotency_key")).toBe(cap.action !== "read")
    }
  })

  it("descriptions stay within the length budget (ratchet: lower it as the longest are trimmed)", () => {
    const BUDGET = 2100
    const over = listed.map(({ d }) => ({ n: d.name, len: (toMcpTool(d as any) as any).description.length })).filter((x) => x.len > BUDGET)
    expect(over).toEqual([])
  })
})
