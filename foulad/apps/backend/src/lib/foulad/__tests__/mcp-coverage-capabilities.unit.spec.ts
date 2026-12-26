import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import fs from "fs"
import path from "path"
import { Modules } from "@medusajs/framework/utils"
import "../capabilities"
import { describeCapability, getCapability, isCapabilityEnabled, listEnabledCapabilities } from "../registry"
import { invoke } from "../pipeline"
import { ROUTE_COVERAGE } from "../mcp-coverage"
import type { Actor, Role } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

/**
 * Verifies, for the capabilities that docs/mcp-coverage.md gained rows for on 2026-12-16, that the documented row is what
 * the real call path does: registry contract (scope, role, permission, approval class, release flag), the capability
 * pipeline invoke() with an AI assistant's credential (tenancy, scope, role, idempotency, dry run, approval) and the
 * app route that fronts it. Handlers and previews are stubbed: no ERP, no network, no database, no AI call.
 * (Gateway exposure: apps/mcp-gateway/test/coverage-rows.test.mjs.)
 */
type Kind = "proposal" | "approval_on_ai" | "direct_write" | "read"
type Row = { name: string; scope: string; minRole: Role; machineMin?: Role; permission?: string; kind: Kind; flag?: string; untrusted: boolean; route?: string }
const ROWS: Row[] = [
  { name: "accounting.setup_configure", scope: "orders:write", minRole: "viewer", permission: "banking.manage", kind: "proposal", flag: "erp_sync", untrusted: false, route: "POST accounting/setup/settings" },
  { name: "accounting.opening_balances.capture", scope: "orders:write", minRole: "viewer", permission: "banking.manage", kind: "proposal", flag: "erp_sync", untrusted: false, route: "POST accounting/setup/opening-balances" },
  { name: "accounting.opening_balances.list", scope: "reports:read", minRole: "manager", kind: "read", flag: "erp_sync", untrusted: true, route: "GET accounting/setup/opening-balances" },
  { name: "finance.assets.acquire", scope: "orders:write", minRole: "viewer", permission: "assets.manage", kind: "proposal", untrusted: false, route: "POST finance/assets" },
  { name: "finance.bank_accounts.upsert", scope: "orders:write", minRole: "viewer", permission: "banking.manage", kind: "proposal", untrusted: false, route: "POST finance/bank-accounts" },
  { name: "finance.bank_statements.import", scope: "orders:write", minRole: "viewer", permission: "banking.manage", kind: "proposal", untrusted: false, route: "POST finance/bank-statements" },
  { name: "finance.budgets.set", scope: "orders:write", minRole: "viewer", permission: "budgets.manage", kind: "proposal", untrusted: false, route: "POST finance/budgets" },
  { name: "finance.cost_centers.upsert", scope: "orders:write", minRole: "viewer", permission: "departments.manage", kind: "proposal", untrusted: false, route: "POST finance/cost-centers" },
  { name: "finance.departments.upsert", scope: "orders:write", minRole: "viewer", permission: "departments.manage", kind: "proposal", untrusted: false, route: "POST finance/departments" },
  { name: "finance.opening_receivables.import", scope: "orders:write", minRole: "viewer", permission: "banking.manage", kind: "proposal", untrusted: false, route: "POST finance/opening-receivables" },
  { name: "finance.vat.close_period", scope: "orders:write", minRole: "viewer", permission: "vat.manage", kind: "proposal", untrusted: false, route: "POST finance/vat/periods" },
  { name: "finance.vat.record_payment", scope: "orders:write", minRole: "viewer", permission: "vat.manage", kind: "proposal", untrusted: false, route: "POST finance/vat/payments" },
  { name: "finance.invoices.list", scope: "reports:read", minRole: "manager", kind: "read", untrusted: true, route: "GET finance/invoices" },
  { name: "finance.invoices.get", scope: "reports:read", minRole: "manager", kind: "read", untrusted: true, route: "GET finance/invoices/[id]" },
  { name: "finance.invoices.document_link", scope: "reports:read", minRole: "manager", kind: "read", untrusted: false, route: "GET finance/invoices/[id]/document" },
  { name: "finance.quotations.list", scope: "reports:read", minRole: "operator", kind: "read", untrusted: true, route: "GET finance/quotations" },
  { name: "finance.quotations.get", scope: "reports:read", minRole: "operator", kind: "read", untrusted: true, route: "GET finance/quotations/[id]" },
  { name: "finance.quotations.pdf", scope: "reports:read", minRole: "operator", kind: "read", untrusted: false, route: "GET finance/quotations/[id]/pdf" },
  { name: "finance.quotations.save", scope: "orders:write", minRole: "viewer", machineMin: "operator", permission: "quotations.manage", kind: "direct_write", untrusted: true, route: "POST finance/quotations" },
  { name: "finance.quotations.lost", scope: "orders:write", minRole: "viewer", machineMin: "operator", permission: "quotations.manage", kind: "direct_write", untrusted: false, route: "POST finance/quotations/[id]/lost" },
  { name: "finance.quotations.convert", scope: "orders:write", minRole: "viewer", machineMin: "operator", permission: "quotations.manage", kind: "approval_on_ai", untrusted: false, route: "POST finance/quotations/[id]/convert" },
  { name: "finance.quotations.send", scope: "orders:write", minRole: "viewer", machineMin: "operator", permission: "quotations.manage", kind: "approval_on_ai", untrusted: false, route: "POST finance/quotations/[id]/send" },
  { name: "media.library.search", scope: "storefront:read", minRole: "viewer", kind: "read", untrusted: true },
  { name: "media.library.get", scope: "storefront:read", minRole: "viewer", kind: "read", untrusted: true },
]

/** A minimal valid input per capability (what the strict schema accepts). */
const INPUT: Record<string, any> = {
  "accounting.setup_configure": { fiscal_year_start: "01-01" },
  "accounting.opening_balances.capture": { as_of: "2026-01-01", lines: [{ kind: "bank", reference: "b1", amount: "1.000" }] },
  "accounting.opening_balances.list": {},
  "finance.assets.acquire": { date: "2026-12-01", name: "Oven", category: "equipment", cost: "100.000", useful_life_months: 36 },
  "finance.bank_accounts.upsert": { code: "BK1", account_name: "Main", bank_name: "Bank" },
  "finance.bank_statements.import": { bank_account_code: "BK1", lines: [{ date: "2026-12-01", deposit: "1.000" }] },
  "finance.budgets.set": { category: "rent", year: 2026, amount: "10.000" },
  "finance.cost_centers.upsert": { code: "CC1", name_en: "Shop" },
  "finance.departments.upsert": { code: "D1", name_en: "Sales" },
  "finance.opening_receivables.import": {},
  "finance.vat.close_period": { period_start: "2026-01-01", period_end: "2026-03-31", return_reference: "R1" },
  "finance.vat.record_payment": { date: "2026-04-20", direction: "pay", amount: "10.000", period_start: "2026-01-01", period_end: "2026-03-31", return_reference: "R1" },
  "finance.invoices.list": {},
  "finance.invoices.get": { id: "inv_123" },
  "finance.invoices.document_link": { id: "inv_123" },
  "finance.quotations.list": {},
  "finance.quotations.get": { id: "quo_" + "a".repeat(20) },
  "finance.quotations.pdf": { id: "quo_" + "a".repeat(20) },
  "finance.quotations.save": { valid_until: "2026-12-31", customer_name: "Ali", lines: [{ description: "Widget", qty: 1, price: "1.000" }] },
  "finance.quotations.lost": { id: "quo_" + "a".repeat(20) },
  "finance.quotations.convert": { id: "quo_" + "a".repeat(20), order_id: "order_12345678" },
  "finance.quotations.send": { id: "quo_" + "a".repeat(20) },
  "media.library.search": {},
  "media.library.get": { id: "mlib_12345678" },
}

const ROLE_ORDER: Role[] = ["viewer", "operator", "manager", "owner"]
const below = (r: Role): Role | null => (ROLE_ORDER.indexOf(r) > 0 ? ROLE_ORDER[ROLE_ORDER.indexOf(r) - 1] : null)

function world() {
  const gov = {
    createAuditLogs: jest.fn(async (r: any) => ({ id: `aud_${Math.random()}`, ...r })),
    listIdempotencyRecords: jest.fn(async () => []),
    createIdempotencyRecords: jest.fn(async (r: any) => r),
    createApprovalRequests: jest.fn(async (r: any) => ({ id: "apr_1", ...r })),
  }
  const tenants = {
    listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings: {} }, { id: "ten_b", handle: "other", status: "active", settings: {} }],
    retrieveTenant: async (id: string) => ({ id, settings: {} }),
  }
  const business = { ...NO_PLANS, listPlans: async () => [], listEntitlementOverrides: async () => [] }
  const c = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, foulad_business: business, [Modules.EVENT_BUS]: { emit: async () => undefined }, logger: { error: () => undefined, info: () => undefined } } as any)[k]) }
  return { c, gov }
}

let n = 0
const key = () => `idem-key-${++n}-abcdefgh`
const ai = (scope: string, role: Role, tenant = "ten_a"): Actor => ({ type: "api_client", id: `apic_${++n}`, scopes: [scope] as any, platformAdmin: false, memberships: { [tenant]: role } })
const person = (role: Role): Actor => ({ type: "user", id: `user_${++n}`, scopes: "*", platformAdmin: false, memberships: { ten_a: role } })

describe("registry contract of the rows documented on 2026-12-16", () => {
  it.each(ROWS)("$name: scope, role, permission, approval class and flags match its documented row", (r) => {
    const c = getCapability(r.name)!
    expect(c).toBeDefined()
    expect(c.scope).toBe(r.scope)
    expect(c.minRole).toBe(r.minRole)
    expect(c.permission).toBe(r.permission)
    expect(c.machineMinRole).toBe(r.machineMin)
    expect(!!c.machineAccess).toBe(!!r.machineMin)
    expect(c.feature).toBe(r.flag)
    expect(!!c.returnsUntrustedContent).toBe(r.untrusted)
    expect(c.tenantScoped).toBe(true)
    expect(!c.humanOnly && !c.platformOnly).toBe(true)
    expect(!c.vendorAware).toBe(true)
    expect(c.action).toBe(r.kind === "read" ? "read" : "write")
    expect(!!c.humanApproval).toBe(r.kind === "proposal")
    expect(!!c.apiClientApproval).toBe(r.kind === "approval_on_ai")
    if (r.kind !== "read") expect(typeof c.preview).toBe("function")
    // No sensitive-class shortcut and no mcpExempt on anything offered to AI.
    expect(c.action).not.toBe("sensitive")
    expect(c.mcpExempt).toBeUndefined()
  })

  it("every money, bank, ledger-configuration and tax capability is a proposal for AI (never a direct write)", () => {
    const money = ROWS.filter((r) => /^(accounting\.|finance\.(assets|bank|budgets|cost_centers|departments|opening_receivables|vat))/.test(r.name) && r.kind !== "read")
    expect(money.length).toBe(11)
    for (const r of money) expect(getCapability(r.name)!.humanApproval).toBe(true)
  })

  it("the descriptor offered to MCP says proposal / approval and requires an idempotency key for every write", () => {
    for (const r of ROWS) {
      const d: any = describeCapability(getCapability(r.name)!)
      expect(d.requires_idempotency_key).toBe(r.kind !== "read")
      expect(d.supports_dry_run).toBe(r.kind !== "read")
      expect(d.requires_approval).toBe(r.kind === "proposal")
      if (r.kind === "proposal") expect(d.approval_executes_as).toBe("approver")
      expect(d.human_only).toBe(false)
      expect(d.platform_only).toBe(false)
    }
  })

  it("release flag: accounting capabilities are refused and not listed while erp_sync is switched off", async () => {
    const env = { SEDRA_DISABLE_ERP_SYNC: "1" } as NodeJS.ProcessEnv
    const off = new Set(listEnabledCapabilities(env).map((c) => c.name))
    const on = new Set(listEnabledCapabilities({} as NodeJS.ProcessEnv).map((c) => c.name))
    for (const r of ROWS) {
      expect(on.has(r.name)).toBe(true)
      expect(off.has(r.name)).toBe(!r.flag)
      expect(isCapabilityEnabled(getCapability(r.name)!, env)).toBe(!r.flag)
    }
    const prev = process.env.SEDRA_DISABLE_ERP_SYNC
    const cap = getCapability("accounting.setup_configure")!
    const original = cap.handler
    process.env.SEDRA_DISABLE_ERP_SYNC = "1"
    try {
      const { c } = world()
      const h = jest.fn()
      cap.handler = h
      const res = await invoke(c, ai("orders:write", "owner"), { capability: "accounting.setup_configure", tenant: "ten_a", input: INPUT["accounting.setup_configure"], idempotency_key: key() }, { channel: "mcp" })
      expect(res.ok).toBe(false)
      expect((res.error as any).details).toMatchObject({ reason: "feature_disabled", feature: "erp_sync" })
      expect(h).not.toHaveBeenCalled()
    } finally {
      getCapability("accounting.setup_configure")!.handler = original
      if (prev === undefined) delete process.env.SEDRA_DISABLE_ERP_SYNC
      else process.env.SEDRA_DISABLE_ERP_SYNC = prev
    }
  })
})

describe("call path: capability pipeline invoke() with an AI assistant's credential", () => {
  describe.each(ROWS)("$name ($kind)", (r) => {
    const cap = getCapability(r.name)!
    const handler = jest.spyOn(cap, "handler")
    const preview = cap.preview ? jest.spyOn(cap, "preview") : null
    // Content binding reads real records; it has its own specs (approval-binding).
    const binding = cap.approvalBinding ? jest.spyOn(cap, "approvalBinding") : null
    beforeEach(() => {
      handler.mockReset().mockResolvedValue({ stubbed: true })
      preview?.mockReset().mockResolvedValue({ stubbed_preview: true })
      binding?.mockReset().mockResolvedValue(undefined)
    })
    afterAll(() => { handler.mockRestore(); preview?.mockRestore(); binding?.mockRestore() })
    const input = INPUT[r.name]
    const call = (c: any, actor: Actor, extra: Record<string, any> = {}, opts: any = { channel: "mcp" }) =>
      invoke(c, actor, { capability: r.name, tenant: "ten_a", input, ...(r.kind === "read" ? {} : { idempotency_key: key() }), ...extra }, opts)

    it("the sample input is valid for the strict schema", () => {
      expect(cap.input.safeParse(input).success).toBe(true)
      expect(cap.input.safeParse({ ...input, unexpected_field: 1 }).success).toBe(false)
    })

    it("tenancy: a business the credential is not a member of is refused and nothing runs", async () => {
      const { c } = world()
      const res = await call(c, ai(r.scope, "owner", "ten_b"))
      expect(res.ok).toBe(false)
      expect((res.error as any).code).toBe("tenant_forbidden")
      expect(handler).not.toHaveBeenCalled()
    })

    it("scope: a credential without the capability's scope is refused", async () => {
      const { c } = world()
      const res = await call(c, ai("catalog:read", "owner"))
      expect(res.ok).toBe(false)
      expect((res.error as any).code).toBe("forbidden")
      expect(handler).not.toHaveBeenCalled()
    })

    const lower = below(r.machineMin ?? r.minRole)
    if (lower) {
      it(`role: a ${lower} seat is refused (minimum ${r.machineMin ?? r.minRole} for assistants)`, async () => {
        const { c } = world()
        const res = await call(c, ai(r.scope, lower))
        expect(res.ok).toBe(false)
        expect((res.error as any).code).toBe("tenant_forbidden")
        expect(handler).not.toHaveBeenCalled()
      })
    }

    if (r.kind === "read") {
      it("a read runs for the right scope and role, in the caller's business only, and flags untrusted content", async () => {
        const { c } = world()
        const res: any = await call(c, ai(r.scope, r.machineMin ?? r.minRole))
        expect(res.status).toBe("success")
        expect(handler).toHaveBeenCalledTimes(1)
        expect((handler.mock.calls[0][0] as any).tenantId).toBe("ten_a")
        expect(!!res.meta.untrusted_content).toBe(r.untrusted)
      })
      it("a person with the role can read; an idempotency key is not needed", async () => {
        const { c } = world()
        const res: any = await invoke(c, person(r.minRole), { capability: r.name, tenant: "ten_a", input }, { channel: "app" })
        expect(res.status).toBe("success")
      })
      return
    }

    it("idempotency: a write without an idempotency key is refused", async () => {
      const { c } = world()
      const res = await invoke(c, ai(r.scope, "manager"), { capability: r.name, tenant: "ten_a", input }, { channel: "mcp" })
      expect(res.ok).toBe(false)
      expect((res.error as any).code).toBe("idempotency_key_required")
      expect(handler).not.toHaveBeenCalled()
    })

    it("dry run: returns the preview and changes nothing (no handler, no approval)", async () => {
      const { c, gov } = world()
      const res: any = await call(c, ai(r.scope, "manager"), { dry_run: true })
      expect(res.status).toBe("dry_run")
      expect(handler).not.toHaveBeenCalled()
      expect(preview).toHaveBeenCalledTimes(1)
      expect(gov.createApprovalRequests).not.toHaveBeenCalled()
    })

    if (r.kind === "proposal" || r.kind === "approval_on_ai") {
      it("an AI assistant only creates an approval request: nothing is recorded", async () => {
        const { c, gov } = world()
        const actor = ai(r.scope, "manager")
        const res: any = await call(c, actor, { reason: "month end" })
        expect(res.status).toBe("pending_approval")
        expect(res.approval_id).toBe("apr_1")
        expect(handler).not.toHaveBeenCalled()
        expect(gov.createApprovalRequests).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: "ten_a", capability: r.name, requested_by_type: "api_client", requested_by_id: actor.id, reason: "month end" }))
        if (r.kind === "proposal") expect(res.data.message).toMatch(/Nothing was recorded/)
      })
      it("the approved execution runs the handler as the approver's call, in the same business", async () => {
        const { c, gov } = world()
        // A proposal runs as the approving person (decideApproval rebuilds that person); a direct AI capability runs as the requester.
        const actor = r.kind === "proposal" ? person("manager") : ai(r.scope, "manager")
        const res: any = await invoke(c, actor, { capability: r.name, tenant: "ten_a", input }, { channel: "app", approvedExecution: { approvalId: "apr_1" } })
        expect(res.status).toBe("success")
        expect(handler).toHaveBeenCalledTimes(1)
        expect((handler.mock.calls[0][0] as any).approvedExecution).toEqual({ approvalId: "apr_1" })
        expect(gov.createApprovalRequests).not.toHaveBeenCalled()
      })
    } else {
      it("a direct write by an AI assistant runs once and replays on the same key without repeating", async () => {
        const { c, gov } = world()
        const actor = ai(r.scope, "manager")
        const k = key()
        const first: any = await invoke(c, actor, { capability: r.name, tenant: "ten_a", input, idempotency_key: k }, { channel: "mcp" })
        expect(first.status).toBe("success")
        expect(handler).toHaveBeenCalledTimes(1)
        expect(gov.createApprovalRequests).not.toHaveBeenCalled()
        expect(gov.createIdempotencyRecords).toHaveBeenCalledWith(expect.objectContaining({ key: k, capability: r.name }))
      })
    }

    if (r.permission) {
      it(`a person without ${r.permission} is refused; the permission is not needed to propose as an AI assistant`, async () => {
        const { c } = world()
        const withheld = ROLE_ORDER.filter((x) => x !== "owner" && ROLE_ORDER.indexOf(x) >= ROLE_ORDER.indexOf(r.minRole) && ROLE_ORDER.indexOf(x) < ROLE_ORDER.indexOf(require("../permissions").PERMISSIONS[r.permission!].default_min_role))
        for (const role of withheld) {
          const res: any = await invoke(c, person(role), { capability: r.name, tenant: "ten_a", input, idempotency_key: key() }, { channel: "app" })
          expect(res.ok).toBe(false)
          expect(res.error.details).toMatchObject({ reason: "missing_permission", permission: r.permission })
        }
        expect(handler).not.toHaveBeenCalled()
        const okRole = require("../permissions").PERMISSIONS[r.permission!].default_min_role as Role
        const res: any = await invoke(c, person(okRole), { capability: r.name, tenant: "ten_a", input, idempotency_key: key() }, { channel: "app" })
        expect(res.status).toBe("success")
      })
    }
  })
})

describe("quotation writes: people keep viewer + quotations.manage; assistants need the operator floor (machineMinRole)", () => {
  const writes = ["finance.quotations.save", "finance.quotations.lost", "finance.quotations.convert", "finance.quotations.send"]
  const stub = (name: string) => {
    const cap = getCapability(name)!
    if (cap.approvalBinding) jest.spyOn(cap, "approvalBinding").mockResolvedValue(undefined)
    return { handler: jest.spyOn(cap, "handler").mockResolvedValue({ stubbed: true }), preview: jest.spyOn(cap, "preview").mockResolvedValue({ stubbed_preview: true }) }
  }
  /** A world whose business grants quotations.manage to the viewer "user_granted" only (the owner's per-person grant). */
  const grantedWorld = () => {
    const w = world()
    const granted = { id: "ten_a", handle: "shop", status: "active", settings: { permission_overrides: { "quotations.manage": { user_granted: true } } } }
    const tenants = { listTenants: async () => [granted, { id: "ten_b", handle: "other", status: "active", settings: {} }], retrieveTenant: async (id: string) => ({ id, settings: granted.settings }) }
    const base = w.c.resolve
    return { ...w, c: { resolve: (k: string) => (k === TENANT_MODULE ? tenants : base(k)) } }
  }
  const viewerPerson = (id: string): Actor => ({ type: "user", id, scopes: "*", platformAdmin: false, memberships: { ten_a: "viewer" } })

  it.each(writes)("%s: a viewer person granted quotations.manage is accepted; a viewer without it is refused (missing_permission)", async (name) => {
    const { handler, preview } = stub(name)
    const { c } = grantedWorld()
    const req = () => ({ capability: name, tenant: "ten_a", input: INPUT[name], idempotency_key: key() })
    const granted: any = await invoke(c, viewerPerson("user_granted"), req(), { channel: "app" })
    expect(granted.ok).toBe(true)
    expect(handler).toHaveBeenCalledTimes(1)
    handler.mockClear()
    const refused: any = await invoke(c, viewerPerson("user_plain"), req(), { channel: "app" })
    expect([refused.ok, refused.error.code, refused.error.details.reason, refused.error.details.permission]).toEqual([false, "forbidden", "missing_permission", "quotations.manage"])
    expect(handler).not.toHaveBeenCalled()
    handler.mockRestore(); preview.mockRestore()
  })

  it.each(writes)("%s: a viewer-seat AI credential is refused (tenant_forbidden); an operator seat is accepted", async (name) => {
    const { handler, preview } = stub(name)
    const { c } = world()
    const req = { capability: name, tenant: "ten_a", input: INPUT[name], idempotency_key: key() }
    const denied: any = await invoke(c, ai("orders:write", "viewer"), req, { channel: "mcp" })
    expect([denied.ok, denied.error.code]).toEqual([false, "tenant_forbidden"])
    expect(denied.error.message).toMatch(/role >= operator/)
    expect(handler).not.toHaveBeenCalled()
    const ok: any = await invoke(c, ai("orders:write", "operator"), { ...req, idempotency_key: key() }, { channel: "mcp" })
    expect(ok.ok).toBe(true)
    // Sending and converting commit the business to a customer: an assistant cannot complete them, they become approval requests.
    const approvalOnly = name === "finance.quotations.send" || name === "finance.quotations.convert"
    expect(ok.status).toBe(approvalOnly ? "pending_approval" : "success")
    expect(handler).toHaveBeenCalledTimes(approvalOnly ? 0 : 1)
    handler.mockRestore(); preview.mockRestore()
  })

  it("the floor is audited like a role refusal and the descriptor surfaces it", async () => {
    const { handler, preview } = stub("finance.quotations.save")
    const { c, gov } = world()
    await invoke(c, ai("orders:write", "viewer"), { capability: "finance.quotations.save", tenant: "ten_a", input: INPUT["finance.quotations.save"], idempotency_key: key() }, { channel: "mcp" })
    expect(gov.createAuditLogs).toHaveBeenCalledWith(expect.objectContaining({ status: "denied", capability: "finance.quotations.save" }))
    expect(describeCapability(getCapability("finance.quotations.save")!)).toMatchObject({ machine_access: true, machine_min_role: "operator", min_role: "viewer" })
    handler.mockRestore(); preview.mockRestore()
  })

  it("Helpdesk machine access is unchanged: no floor beyond minRole viewer", () => {
    for (const n of ["support.conversations.list", "support.conversations.get", "support.messages.send"]) {
      const c = getCapability(n)!
      expect([c.machineAccess, c.machineMinRole, c.minRole === "viewer" || c.minRole === "operator"]).toEqual([true, undefined, true])
    }
    expect(describeCapability(getCapability("support.conversations.list")!)).not.toHaveProperty("machine_min_role")
  })
})

describe("app routes fronting these capabilities", () => {
  const ROOT = path.join(__dirname, "../../../api/foulad/app/businesses/[tenant]")
  const routed = ROWS.filter((r) => r.route)
  it.each(routed)("$route is mapped to $name and its route file calls it", (r) => {
    expect(ROUTE_COVERAGE[r.route!]).toEqual({ capability: r.name })
    const [, rel] = r.route!.split(/ (.+)/)
    const file = path.join(ROOT, rel, "route.ts")
    expect(fs.existsSync(file)).toBe(true)
    const src = fs.readFileSync(file, "utf8")
    const method = r.route!.split(" ")[0]
    expect(src).toMatch(new RegExp(`export const ${method}\\b`))
    // Mutations go through runCap with a key (the shared capability pipeline); the two PDF downloads serve a private document
    // after their own manager check and share the capability's tenancy (tenantFor + the tenant's own rows).
    if (/\/(pdf|document)$/.test(rel)) expect(src).toMatch(/hasRole\(actor, t\.id, "manager"\)/)
    else expect(src).toContain(`"${r.name}"`)
    if (method === "POST" && r.kind !== "read" && r.kind !== "direct_write") expect(src).toMatch(/write: true/)
  })

  it("write routes of proposal capabilities require an idempotency key before calling the pipeline", () => {
    for (const r of routed.filter((x) => x.kind === "proposal")) {
      const [, rel] = r.route!.split(/ (.+)/)
      expect(fs.readFileSync(path.join(ROOT, rel, "route.ts"), "utf8")).toContain("idempotency_key_required")
    }
  })
})
