import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => [], stockLocationIds: async () => [] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../push", () => ({ notifyUsers: jest.fn(async () => ({ sent: 0 })) }))
jest.mock("../rate-limit", () => ({ rateLimit: () => ({ allowed: true, retryAfterMs: 0 }) }))
import { z } from "zod"
import { listCapabilities } from "../capabilities"
import { describeCapability } from "../registry"
import { invoke, decideApproval } from "../pipeline"
import { ALL_SCOPES, GRANTABLE_SCOPES, READ_ONLY_SCOPES, type Actor, type Role } from "../authz"
import { hasPermission } from "../permissions"
import { minimiseForAssistant } from "../assistant-minimise"
import { usableBy, LISTED_THOUGH_REFUSED, machineRefused } from "../merchant-only"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

/**
 * Registry consistency gate: fails the build when a capability's action type, scope, minimum role, permission or approval
 * requirement disagree with each other or with what the pipeline enforces. Every capability in the registry is covered
 * automatically. Do not add an exception without a security review.
 */

/** A write whose own scope is a read scope. approvals.revise re-runs the original capability, which checks that one's scope. */
const DELEGATING = new Set(["approvals.revise"])

const caps = listCapabilities()
const writes = caps.filter((c) => c.action !== "read")
const forMachines = caps.filter((c) => !c.humanOnly && !c.platformOnly)

/**
 * Reviewed approval class of every write offered to credentials. Written by hand, never generated: no environment
 * variable or doc regeneration changes it. A capability that gains, loses or changes an approval requirement, and every
 * new write, fails here until someone edits this table in a reviewed change.
 */
const words = (s: string) => s.trim().split(/\s+/)
const APPROVAL_CLASSES = {
  sensitive: words(`
    accounting.retry_failed
    bookings.cancel_request
    campaigns.schedule
    catalog.prices.bulk_update
    catalog.products.delete
    catalog.variants.delete
    marketplace.vendors.set_commission
    orders.refund
    promotions.delete
    website.publish
    website.republish
    website.rollback
    website.schedule_publish
    website.unpublish
  `),
  approval: words(`
    accounting.opening_balances.capture
    accounting.reconcile_held_refund
    accounting.setup_configure
    checkout.settings.set
    customers.contact.update
    customers.relationship.set
    finance.assets.acquire
    finance.bank.allocate
    finance.bank.allocation.correct
    finance.bank.allocation.reverse
    finance.bank.clear
    finance.bank_accounts.upsert
    finance.bank_statements.import
    finance.budgets.set
    finance.cost_centers.upsert
    finance.departments.upsert
    finance.expenses.create
    finance.expenses.delete
    finance.expenses.update
    finance.opening_receivables.import
    finance.purchase_orders.cancel
    finance.purchase_orders.create
    finance.purchase_orders.open
    finance.purchase_orders.receive
    finance.purchase_orders.update
    finance.purchases.advance
    finance.purchases.advance_allocate
    finance.purchases.invoice
    finance.purchases.pay
    finance.purchases.refund
    finance.purchases.return
    finance.purchases.suppliers.upsert
    finance.vat.close_period
    finance.vat.record_payment
    memory.decisions.decide
    memory.entries.confirm
    memory.objectives.set_status
    memory.plans.decide
    memory.policies.decide
    memory.recommendations.respond
    memory.reviews.complete
    memory.settings.set
    orders.cancel
    orders.customer_requests.decide
    payments.capture_resolutions.propose
    payments.confirm
    payments.offline_methods.set
    payments.paid_session.complete
    payments.record
    payments.refund_external_confirm
    payments.refund_record
    payments.refund_record_external
    payments.reverse
    subscription.cancel
    subscription.change
  `),
  part: words(`
    website.discard_draft
    website.schedule.cancel
    bookings.services.upsert
    business.profile.update
    calendar.preferences.set
    campaigns.cancel
    campaigns.retry
    catalog.products.create
    catalog.products.update
    catalog.variants.create
    catalog.variants.update
    delivery.options.create
    delivery.options.delete
    delivery.options.update
    finance.quotations.convert
    finance.quotations.send
    marketplace.vendors.set_status
    promotions.create
    promotions.set_status
    promotions.update
  `),
  direct: words(`
    approvals.revise
    bookings.approve
    bookings.assign
    bookings.check_in
    bookings.complete
    bookings.confirm
    bookings.exceptions.add
    bookings.exceptions.remove
    bookings.hold
    bookings.locations.upsert
    bookings.no_show
    bookings.note
    bookings.reschedule
    bookings.resources.upsert
    bookings.schedule.set
    bookings.staff.upsert
    bookings.start
    calendar.events.create
    calendar.events.delete
    campaigns.create
    campaigns.opportunities.convert
    campaigns.preview_link
    campaigns.update
    catalog.categories.create
    catalog.categories.update
    customers.business.create
    customers.kind.set
    customers.notes.update
    devices.config.update
    domains.add
    domains.check
    finance.quotations.lost
    finance.quotations.save
    inventory.levels.bulk_set
    inventory.levels.set
    locations.address.set
    media.crop
    media.delete
    media.import_attachment
    media.import_url
    media.replace_in_draft
    media.update
    media.upload_url.create
    memory.assignments.save
    memory.decisions.propose
    memory.entries.archive
    memory.entries.write
    memory.handoff.write
    memory.objectives.save
    memory.plans.save
    memory.policies.save
    memory.recommendations.propose
    memory.reviews.prepare
    office.assignment.report
    orders.accept
    orders.create
    orders.customer_requests.update
    orders.delivery.mark_delivered
    orders.fulfillment.create
    orders.note.update
    orders.prepare
    orders.ready
    orders.shipment.create
    participation.listings.submit
    participation.listings.unpublish
    storefront.content.update
    support.ai.set
    support.conversations.create
    support.conversations.escalate
    support.conversations.triage
    support.conversations.update
    support.drafts.discard
    support.drafts.send
    support.messages.send
    support.messages.update
    support.settings.set
    website.apply_template website.design.update
    website.editor.apply
    website.media.assign
    website.preview_link
    website.update_draft
  `),
}

const classOf = (c: (typeof caps)[number]) => (c.action === "sensitive" ? "sensitive" : c.humanApproval ? "approval" : c.apiClientApproval ? "part" : "direct")

describe("registry consistency", () => {
  it("every write offered to credentials keeps its reviewed approval class", () => {
    const actual = Object.fromEntries(writes.filter((c) => !c.humanOnly && !c.platformOnly).map((c) => [c.name, classOf(c)]))
    const reviewed = Object.fromEntries(Object.entries(APPROVAL_CLASSES).flatMap(([k, names]) => names.map((n) => [n, k])))
    expect(actual).toEqual(reviewed)
  })
  it("every capability has a known action, scope and minimum role", () => {
    for (const c of caps) {
      expect(["read", "write", "sensitive"]).toContain(c.action)
      expect(ALL_SCOPES as readonly string[]).toContain(c.scope)
      expect(["viewer", "operator", "manager", "owner"]).toContain(c.minRole)
    }
  })
  it("no write or sensitive capability offered to credentials accepts a read scope", () => {
    expect(writes.filter((c) => !c.humanOnly && !c.platformOnly && c.scope.endsWith(":read") && !DELEGATING.has(c.name)).map((c) => c.name)).toEqual([])
  })
  it("a write or sensitive capability never declares a read scope, people-only ones included", () => {
    // The check above skips capabilities credentials never reach; their declaration still has to say what they are.
    expect(writes.filter((c) => c.scope.endsWith(":read") && !DELEGATING.has(c.name)).map((c) => `${c.name} (${c.scope})`)).toEqual([])
  })
  it("a capability only people may run declares a scope no credential can be granted, or a scope of its own domain", () => {
    const wrong = caps.filter((c) => (c.humanOnly || c.platformOnly) && c.action !== "read" && !c.scope.endsWith(":write") && !c.scope.endsWith(":create") && c.scope !== "payments:sensitive")
    expect(wrong.map((c) => `${c.name} (${c.scope})`)).toEqual([])
  })
  it("no read capability asks for a write scope", () => {
    expect(caps.filter((c) => c.action === "read" && !c.scope.endsWith(":read")).map((c) => c.name)).toEqual([])
  })
  it("a write open to the viewer role is gated for people by a permission", () => {
    expect(writes.filter((c) => c.tenantScoped && !c.humanOnly && c.minRole === "viewer" && !c.permission && !DELEGATING.has(c.name)).map((c) => c.name)).toEqual([])
  })
  it("sensitive capabilities need a manager or owner and show a preview", () => {
    expect(caps.filter((c) => c.action === "sensitive" && (!["manager", "owner"].includes(c.minRole) || !c.preview)).map((c) => c.name)).toEqual([])
  })
  it("approval and machine settings are only set where they mean something", () => {
    expect(caps.filter((c) => (c.humanApproval || c.apiClientApproval) && c.action === "read").map((c) => c.name)).toEqual([])
    expect(caps.filter((c) => c.machineMinRole && !c.machineAccess).map((c) => c.name)).toEqual([])
    expect(writes.filter((c) => !c.tenantScoped).map((c) => c.name)).toEqual([])
  })
  it("a permission that machines can never satisfy is not listed as usable, apart from the baseline exception", () => {
    const listed = forMachines.filter((c) => machineRefused(c) && !LISTED_THOUGH_REFUSED.has(c.name))
    for (const c of listed) expect(usableBy({ type: "api_client", id: "a", scopes: [...ALL_SCOPES], platformAdmin: false, memberships: { ten_a: "owner" } }, c)).toBe(false)
  })
})

/** In-memory container: one business (ten_a, "shop-a") and a second one (ten_b, "shop-b"). */
function container() {
  const tenants: any[] = [
    { id: "ten_a", handle: "shop-a", name: "Shop A", status: "active", settings: {} },
    { id: "ten_b", handle: "shop-b", name: "Shop B", status: "active", settings: {} },
  ]
  const approvals: any[] = []
  const match = (r: any, f: any) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
  const tm = { listTenants: async (f: any) => tenants.filter((t) => match(t, f)), retrieveTenant: async (id: string) => tenants.find((t) => t.id === id), listTenantMembers: async () => [] }
  const gov = {
    createAuditLogs: async () => ({ id: "aud_1" }),
    listIdempotencyRecords: async () => [],
    createIdempotencyRecords: async (d: any) => d,
    createApprovalRequests: async (d: any) => { const r = { id: `apr_${approvals.length + 1}`, status: "pending", ...d }; approvals.push(r); return r },
    listApprovalRequests: async (f: any) => approvals.filter((a) => match(a, f)),
  }
  const c = { resolve: (k: string) => (k === TENANT_MODULE ? tm : k === AGENT_GOVERNANCE_MODULE ? gov : k === "foulad_business" ? NO_PLANS : k === "logger" ? { warn() {}, error() {}, info() {} } : undefined) }
  return { c, approvals }
}

const machine = (scopes: readonly string[], role: Role): Actor => ({ type: "api_client", id: `apic_${role}_${scopes.length}`, scopes: [...scopes] as any, platformAdmin: false, memberships: { ten_a: role } })

/** Runs one capability through the real pipeline with its handler replaced, so a test only observes authorization. */
async function attempt(cap: (typeof caps)[number], actor: Actor, tenant: string) {
  const { c, approvals } = container()
  const saved = { handler: cap.handler, preview: cap.preview, input: cap.input, when: cap.apiClientApproval?.when }
  const handler = jest.fn(async () => ({}))
  Object.assign(cap, { handler, preview: cap.preview ? async () => ({}) : undefined, input: z.any() })
  if (cap.apiClientApproval) cap.apiClientApproval.when = () => true
  try {
    const r = await invoke(c, actor, { capability: cap.name, tenant, input: {}, idempotency_key: "gate-test-key" }, { channel: "mcp" })
    return { r, ran: handler.mock.calls.length > 0, approvals }
  } finally {
    Object.assign(cap, { handler: saved.handler, preview: saved.preview, input: saved.input })
    if (cap.apiClientApproval) cap.apiClientApproval.when = saved.when!
  }
}

/** Input properties (dotted path) whose name mentions consent, with the JSON schema node of each. */
const consentFields = (c: (typeof caps)[number]) => {
  const out: Array<[string, any]> = []
  const walk = (node: any, path: string) => {
    if (!node || typeof node !== "object") return
    for (const [k, v] of Object.entries<any>(node.properties ?? {})) {
      if (/consent|opt_?in|terms_(accept|agree)|accepted?_terms|agreed?_to/i.test(k)) out.push([`${path}${k}`, v])
      walk(v, `${path}${k}.`)
    }
    for (const key of ["items", "additionalProperties"]) walk(node[key], `${path}${key}.`)
    for (const key of ["anyOf", "oneOf", "allOf"]) for (const n of node[key] ?? []) walk(n, path)
  }
  walk(describeCapability(c).input_schema, "")
  return out
}
const onlyFalse = (n: any): boolean => n?.const === false || (Array.isArray(n?.enum) && n.enum.every((v: unknown) => v === false)) || [...(n?.anyOf ?? []), ...(n?.oneOf ?? [])].every((x: any) => onlyFalse(x)) && !!(n?.anyOf ?? n?.oneOf)

describe("consent", () => {
  it("a capability credentials can run never grants consent: a consent input accepts only false, or the capability is for people", () => {
    const grants = forMachines.flatMap((c) => consentFields(c).filter(([, node]) => !onlyFalse(node)).map(([p]) => `${c.name}: ${p} accepts a value other than false`))
    expect(grants).toEqual([])
  })
  it("a consent input is recognised: customers.relationship.set withdraws consent and nothing else", () => {
    const c = caps.find((x) => x.name === "customers.relationship.set")!
    expect(consentFields(c).map(([p]) => p)).toEqual(["marketing_consent"])
    expect(c.input.safeParse({ customer_id: "cus_1", marketing_consent: true }).success).toBe(false)
  })
})

describe("server enforcement, every capability", () => {
  it.each(["viewer", "operator", "manager", "owner"] as const)("a read-only credential (role %s) runs no change and creates no proposal", async (role) => {
    const through: string[] = []
    for (const cap of writes) {
      const { r, ran, approvals } = await attempt(cap, machine(READ_ONLY_SCOPES, role), "shop-a")
      if (ran || approvals.length || r.ok) through.push(cap.name)
      expect(usableBy(machine(READ_ONLY_SCOPES, role), cap)).toBe(false)
    }
    expect(through).toEqual([])
  })

  it("a viewer-seated credential runs no change and creates no proposal, whatever its scopes", async () => {
    const through: string[] = []
    for (const cap of writes) {
      const { r, ran, approvals } = await attempt(cap, machine(GRANTABLE_SCOPES, "viewer"), "shop-a")
      if (ran || approvals.length || r.ok) through.push(cap.name)
      expect(usableBy(machine(GRANTABLE_SCOPES, "viewer"), cap)).toBe(false)
    }
    expect(through).toEqual([])
  })

  it("a full credential of one business reaches nothing in another", async () => {
    const through: string[] = []
    for (const cap of caps.filter((c) => c.tenantScoped)) {
      const { r, ran, approvals } = await attempt(cap, machine(GRANTABLE_SCOPES, "owner"), "shop-b")
      if (ran || approvals.length || r.ok) through.push(cap.name)
    }
    expect(through).toEqual([])
  })

  it("people-only and platform-only capabilities refuse every credential", async () => {
    const through: string[] = []
    for (const cap of caps.filter((c) => c.humanOnly || c.platformOnly)) {
      const { r, ran } = await attempt(cap, machine(ALL_SCOPES, "owner"), "shop-a")
      if (ran || r.ok) through.push(cap.name)
    }
    expect(through).toEqual([])
  })

  it("sensitive and approval capabilities never execute for a credential, and no credential can approve", async () => {
    const executed: string[] = []
    let proposed = 0
    for (const cap of forMachines.filter((c) => c.action === "sensitive" || c.humanApproval || c.apiClientApproval)) {
      const { ran, approvals, r } = await attempt(cap, machine(GRANTABLE_SCOPES, "owner"), "shop-a")
      if (ran) executed.push(cap.name)
      if (r.status === "pending_approval") proposed++
      expect(approvals.length).toBe(r.status === "pending_approval" ? 1 : 0)
    }
    expect(executed).toEqual([])
    expect(proposed).toBeGreaterThan(20)
    const { c, approvals } = container()
    approvals.push({ id: "apr_1", tenant_id: "ten_a", status: "pending", capability: "orders.refund", input: {}, requested_by_type: "api_client", requested_by_id: "apic_x", expires_at: new Date(Date.now() + 60_000) })
    await expect(decideApproval(c, machine(GRANTABLE_SCOPES, "owner"), "apr_1", "approve")).rejects.toMatchObject({ code: "forbidden" })
    expect(approvals[0].status).toBe("pending")
  })
})

describe("customer notes", () => {
  const user = (id: string): Actor => ({ type: "user", id, scopes: "*", platformAdmin: false, memberships: { ten_a: "operator" } })
  const tenant = (o: Record<string, Record<string, boolean>>) => ({ id: "ten_a", settings: { permission_overrides: o } })

  it("has its own permission that follows customers.manage until set itself", () => {
    const notes = (o: Record<string, Record<string, boolean>>) => hasPermission(user("u1"), tenant(o), "customers.notes")
    expect(notes({})).toBe(false)
    expect(notes({ "customers.manage": { u1: true } })).toBe(true)
    expect(notes({ "customers.manage": { u1: true }, "customers.notes": { u1: false } })).toBe(false)
    expect(notes({ "customers.notes": { u1: true } })).toBe(true)
    expect(hasPermission(user("u1"), tenant({ "customers.notes": { u1: true } }), "customers.manage")).toBe(false)
  })
  it("note text is withheld from assistants", () => {
    const data = { relationship: { notes: "private remark" } }
    for (const name of ["customers.get", "customers.notes.update", "customers.kind.set", "customers.business.create", "customers.relationship.set"]) {
      expect(JSON.stringify(minimiseForAssistant(name, machine(GRANTABLE_SCOPES, "owner"), data))).not.toContain("private remark")
    }
  })
})

describe("approvals.revise runs only what the credential could propose itself", () => {
  const revise = caps.find((c) => c.name === "approvals.revise")!
  const rejected = (by: Actor) => ({ id: "apr_9", tenant_id: "ten_a", status: "rejected", capability: "catalog.products.delete", input: { product_id: "prod_1" }, requested_by_type: "api_client", requested_by_id: by.id, vendor_id: null, preview: {}, decided_at: new Date(), result: { decision: "changes_requested", requested_changes: "use the other product" } })
  const run = async (actor: Actor, dry: boolean) => {
    const { c, approvals } = container()
    approvals.push(rejected(actor))
    const r = await invoke(c, actor, { capability: "approvals.revise", tenant: "shop-a", input: { approval_id: "apr_9", input: { product_id: "prod_2" } }, idempotency_key: "revise-gate-key", dry_run: dry }, { channel: "mcp" })
    return { r, approvals }
  }
  const asOperator = (scopes: string[]): Actor => ({ ...machine(scopes, "operator"), id: `apic_revise_${scopes.join("_")}` })

  it("is still a write that is declared against operations:read, listed in the delegating set on purpose", () => {
    expect(revise.action).toBe("write")
    expect(revise.scope).toBe("operations:read")
    expect(DELEGATING.has(revise.name)).toBe(true)
  })
  it("a dry run is refused for a credential that does not hold the original capability's scope, naming it", async () => {
    const { r, approvals } = await run(asOperator(["operations:read", "orders:write"]), true)
    expect(r.ok).toBe(false)
    expect((r as any).error.message).toBe("Missing scope catalog:write")
    expect(approvals).toHaveLength(1)
  })
  it("a real revision is refused the same way and proposes nothing", async () => {
    const { r, approvals } = await run(asOperator(["operations:read", "orders:write"]), false)
    expect(r.ok).toBe(false)
    expect((r as any).error.message).toBe("Missing scope catalog:write")
    expect(approvals).toHaveLength(1)
  })
  it("a read-only credential and a viewer-seated one are refused", async () => {
    for (const a of [machine(READ_ONLY_SCOPES, "operator"), machine(["operations:read", "catalog:write"], "viewer")]) {
      const { r, approvals } = await run(a, true)
      expect(r.ok).toBe(false)
      expect(approvals).toHaveLength(1)
    }
  })
  it("a credential holding the original capability's scope still gets its preview", async () => {
    const { r } = await run(asOperator(["operations:read", "catalog:write"]), true)
    expect(r.ok).toBe(true)
    expect((r as any).status).toBe("dry_run")
  })
  it("another credential's proposal stays invisible", async () => {
    const { c, approvals } = container()
    approvals.push(rejected(asOperator(["operations:read", "catalog:write"])))
    const other = { ...asOperator(["operations:read", "catalog:write"]), id: "apic_other" }
    const r = await invoke(c, other, { capability: "approvals.revise", tenant: "shop-a", input: { approval_id: "apr_9", input: {} }, idempotency_key: "revise-gate-key-2", dry_run: true }, { channel: "mcp" })
    expect(r.ok).toBe(false)
  })
})
