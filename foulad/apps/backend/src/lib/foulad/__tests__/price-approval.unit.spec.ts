import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: { stockLocationIds: async () => ["sloc_1"] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { z } from "zod"
import { Modules } from "@medusajs/framework/utils"
import { listCapabilities, getCapability } from "../capabilities"
import { defineCapability, type Capability } from "../registry"
import { decideApproval, invoke, NO_SIDE_EFFECT_RETRYABLE_REASONS } from "../pipeline"
import { FouladError } from "../errors"
import { fakeApprovalPg } from "./fake-approval-pg"
import type { Actor } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { BOOKING_MODULE } from "../../../modules/booking"

/**
 * MCP-S-02 contract: the consent screen promises that price changes by AI assistants need the owner's approval
 * (ai-authorization.ts SCOPE_INFO "catalog:write" and HUMAN_ONLY). Every capability whose input has a money field
 * (price, amount, value, fee, deposit, discount, rate, cost, total, tax-inclusive) must therefore be
 * approval-gated for API clients, or be exempted here with a reason.
 */
const MONEY_FIELD = /(^|_)(price|prices|amount|amounts|value|values|fee|fees|deposit|deposits|discount|discounts|rate|rates|cost|costs|total|totals|tax|inclusive)($|_)/i

/** Documented exemptions: capabilities whose money-named input never changes what customers pay. */
const PRICE_EXEMPT: Record<string, string> = {
  "finance.quotations.save": "A draft quotation binds nothing and charges nobody; its prices reach a customer only through finance.quotations.send, which always needs a person's approval for API clients.",
  "finance.erp_report": "Read-only ledger report (action read, nothing is written or charged). Its amount filter (expense_duplicates only) is a search value to find existing expenses of that amount before a draft is recorded; it never sets a price or an amount that is booked, and recording an expense stays finance.expenses.create, a person's approval.",
  "memory.objectives.save": "Business Workspace objectives: baseline, target and current values are KPI figures (for example monthly sales) that are recorded and reported, never charged to customers; an assistant's objective stays proposed until a person activates it.",
}

/**
 * Capabilities that change what customers pay without a money field: activation, publishing and hiding
 * (create-then-swap). They must be gated for API clients too.
 */
const VISIBILITY_GATED = ["promotions.set_status", "catalog.products.update", "delivery.options.delete"]

function fieldNames(schema: any, path = ""): string[] {
  if (!schema || typeof schema !== "object") return []
  const out: string[] = []
  for (const [k, v] of Object.entries<any>(schema.properties ?? {})) out.push(`${path}${k}`, ...fieldNames(v, `${path}${k}.`))
  if (schema.items) out.push(...fieldNames(schema.items, `${path}[].`))
  for (const s of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) out.push(...fieldNames(s, path))
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") out.push(...fieldNames(schema.additionalProperties, `${path}*.`))
  return out
}
const moneyFields = (c: Capability<any>) =>
  fieldNames(z.toJSONSchema(c.input, { io: "input" } as any)).filter((f) => MONEY_FIELD.test(f.split(".").pop()!))
const gatedForApiClients = (c: Capability<any>) => c.action === "sensitive" || !!c.humanApproval || !!c.humanOnly || !!c.platformOnly || !!c.apiClientApproval
const when = (name: string) => getCapability(name)!.apiClientApproval!.when

describe("MCP-S-02: money changes by API clients need approval", () => {
  const caps = listCapabilities()

  it("the scan finds money fields (price, amount, value, fee_value, deposit.value, tax_inclusive)", () => {
    const hits = Object.fromEntries(caps.map((c) => [c.name, moneyFields(c)]))
    for (const n of ["catalog.variants.update", "catalog.prices.bulk_update", "orders.refund", "payments.record", "delivery.options.update", "promotions.create"]) expect(hits[n].length).toBeGreaterThan(0)
    expect(hits["bookings.services.upsert"]).toEqual(expect.arrayContaining(["price", "tax_inclusive", "deposit.value", "cancellation_policy.fee_value"]))
  })

  it("every capability with a money field is approval-gated for API clients or exempted with a reason", () => {
    const ungated = caps.filter((c) => moneyFields(c).length && !gatedForApiClients(c) && !PRICE_EXEMPT[c.name]).map((c) => `${c.name} (${moneyFields(c).join(", ")})`)
    expect(ungated).toEqual([])
  })

  it("activation, publishing and hiding capabilities are gated for API clients", () => {
    for (const n of VISIBILITY_GATED) expect(getCapability(n)?.apiClientApproval).toBeDefined()
  })

  it("exemptions are current, needed and explained", () => {
    for (const [name, reason] of Object.entries(PRICE_EXEMPT)) {
      const c = getCapability(name)
      expect(c).toBeDefined()
      expect(moneyFields(c!).length).toBeGreaterThan(0)
      expect(gatedForApiClients(c!)).toBe(false)
      expect(reason.length).toBeGreaterThan(30)
    }
  })

  it("partial gates have a reason and say so in the description", () => {
    for (const c of caps.filter((x) => x.apiClientApproval)) {
      expect(c.apiClientApproval!.reason.length).toBeGreaterThan(5)
      expect(c.description).toMatch(/approval/i)
    }
  })

  it("catalog.variants.update: only a price change is gated", async () => {
    expect(await when("catalog.variants.update")({} as any, { id: "variant_1", price: 0.01 })).toBe(true)
    expect(await when("catalog.variants.update")({} as any, { id: "variant_1", price: 0 })).toBe(true)
    expect(await when("catalog.variants.update")({} as any, { id: "variant_1", title: "Large", sku: "L-1", manage_inventory: false })).toBe(false)
  })

  it("promotions: creating active and activating are gated; drafts and deactivation are not", async () => {
    expect(await when("promotions.create")({} as any, { code: "X10", type: "percentage", value: 90, activate: true })).toBe(true)
    expect(await when("promotions.create")({} as any, { code: "X10", type: "percentage", value: 90, activate: false })).toBe(false)
    expect(await when("promotions.set_status")({} as any, { id: "promo_1", status: "active" })).toBe(true)
    expect(await when("promotions.set_status")({} as any, { id: "promo_1", status: "inactive" })).toBe(false)
    expect(await when("promotions.set_status")({} as any, { id: "promo_1", status: "draft" })).toBe(false)
  })

  describe("create-then-swap: products and variants", () => {
    const productCtx = (status: string) => ({ tenantId: "ten_a", vendorId: null, container: { resolve: (k: string) => (k === Modules.PRODUCT ? { listProducts: async () => [{ id: "prod_1", status }] } : null) } }) as any
    it("a new variant of a published product is gated; of a draft it is not", async () => {
      expect(await when("catalog.variants.create")(productCtx("published"), { product_id: "prod_1", title: "XS", price: 0.001 } as any)).toBe(true)
      expect(await when("catalog.variants.create")(productCtx("draft"), { product_id: "prod_1", title: "XS", price: 0.001 } as any)).toBe(false)
    })
    it("creating a published product is gated; a draft is not", async () => {
      expect(await when("catalog.products.create")({} as any, { title: "x", status: "published", variants: [{ price: 0.001 }] } as any)).toBe(true)
      expect(await when("catalog.products.create")({} as any, { title: "x", status: "draft", variants: [{ price: 0.001 }] } as any)).toBe(false)
    })
    it("publishing a draft is gated; other product edits and re-saving a published product are not", async () => {
      expect(await when("catalog.products.update")(productCtx("draft"), { id: "prod_1", status: "published" })).toBe(true)
      expect(await when("catalog.products.update")(productCtx("published"), { id: "prod_1", status: "published" })).toBe(false)
      expect(await when("catalog.products.update")(productCtx("draft"), { id: "prod_1", title: "New name" })).toBe(false)
      expect(await when("catalog.products.update")(productCtx("published"), { id: "prod_1", status: "draft" })).toBe(false)
    })
  })

  describe("create-then-swap: delivery options", () => {
    // paid: 2.5 enabled; cheap: 0 enabled; hidden: 0 disabled; dear: 5 enabled.
    const opts = [
      { id: "so_paid", amount: 2.5, enabled: true }, { id: "so_cheap", amount: 0, enabled: true },
      { id: "so_hidden", amount: 0, enabled: false }, { id: "so_dear", amount: 5, enabled: true },
    ]
    const ctx = {
      tenantId: "ten_a",
      container: { resolve: (k: string) => {
        if (k === TENANT_MODULE) return { retrieveTenant: async () => ({ id: "ten_a", handle: "shop", default_currency_code: "bhd" }) }
        if (k === "query") return { graph: async ({ entity, filters }: any) => {
          if (entity === "stock_location") return { data: [{ id: "sloc_1", fulfillment_sets: [{ id: "fs_1", service_zones: [{ id: "sz_1", shipping_options: opts.map((o) => ({ id: o.id })) }] }] }] }
          const ids = [].concat(filters.id)
          return { data: opts.filter((o) => ids.includes(o.id as never)).map((o) => ({ id: o.id, name: o.id, type: { code: "shop-delivery" }, prices: [{ amount: o.amount, currency_code: "bhd" }], rules: [{ attribute: "enabled_in_store", value: String(o.enabled) }] })) }
        } }
        return null
      } },
    } as any
    it("an enabled new option is gated; a disabled one is not", async () => {
      expect(await when("delivery.options.create")({} as any, { kind: "delivery", name: "Free", amount: 0, enabled: true } as any)).toBe(true)
      expect(await when("delivery.options.create")({} as any, { kind: "delivery", name: "Free", amount: 0, enabled: false } as any)).toBe(false)
    })
    it("fee changes and enabling a hidden option are gated", async () => {
      expect(await when("delivery.options.update")(ctx, { id: "so_paid", amount: 0 })).toBe(true)
      expect(await when("delivery.options.update")(ctx, { id: "so_hidden", enabled: true })).toBe(true)
    })
    it("hiding or removing a paid option while a cheaper one stays visible is gated; the cheapest, a free one, or a name change is not", async () => {
      expect(await when("delivery.options.update")(ctx, { id: "so_paid", enabled: false })).toBe(true)
      expect(await when("delivery.options.update")(ctx, { id: "so_dear", enabled: false })).toBe(true)
      expect(await when("delivery.options.update")(ctx, { id: "so_cheap", enabled: false })).toBe(false)
      expect(await when("delivery.options.update")(ctx, { id: "so_paid", name: "Express" } as any)).toBe(false)
      expect(await when("delivery.options.delete")(ctx, { id: "so_paid" })).toBe(true)
      expect(await when("delivery.options.delete")(ctx, { id: "so_cheap" })).toBe(false)
      expect(await when("delivery.options.delete")(ctx, { id: "so_hidden" })).toBe(false)
    })
    it("the fee approval shows the old and new fee and records what it was requested against", async () => {
      const p: any = await getCapability("delivery.options.update")!.preview!(ctx, { id: "so_paid", amount: 1 })
      expect(p.fee).toEqual({ currency_code: "bhd", old_amount: 2.5, new_amount: 1 })
      expect(p.price_check).toEqual({ currency_code: "bhd", amount: 2.5 })
    })
  })

  describe("bookings.services.upsert", () => {
    const stored: Record<string, any> = {
      bsvc_paid: { id: "bsvc_paid", tenant_id: "ten_a", price: "10.000", currency_code: "bhd", tax_inclusive: true, deposit: { type: "fixed", value: 2 }, cancellation_policy: { fee_type: "none" }, status: "active", online_bookable: true, marketplace_visible: false },
      bsvc_free: { id: "bsvc_free", tenant_id: "ten_a", price: "0", currency_code: "bhd", tax_inclusive: true, deposit: null, cancellation_policy: null, status: "active", online_bookable: true, marketplace_visible: false },
      bsvc_hidden: { id: "bsvc_hidden", tenant_id: "ten_a", price: "0.001", currency_code: "bhd", tax_inclusive: true, deposit: null, cancellation_policy: null, status: "inactive", online_bookable: true, marketplace_visible: false },
    }
    const listBookingServices = jest.fn(async (f: any) => (stored[f.id] && stored[f.id].tenant_id === f.tenant_id ? [stored[f.id]] : []))
    const ctx: any = { tenantId: "ten_a", container: { resolve: (k: string) => (k === BOOKING_MODULE ? { listBookingServices } : null) } }
    const w = when("bookings.services.upsert")
    const base = { id: "bsvc_paid", name: "Cut", price: 10, currency_code: "bhd", duration_min: 30, location_ids: ["bloc_1"] } as any
    it("money terms of an existing service: price, currency, tax-inclusive, deposit and cancellation fee are gated; other edits are not", async () => {
      expect(await w(ctx, base)).toBe(false)
      expect(await w(ctx, { ...base, name: "Haircut", deposit: { type: "fixed", value: 2 }, cancellation_policy: { fee_type: "none" } })).toBe(false)
      expect(await w(ctx, { ...base, price: 1 })).toBe(true)
      expect(await w(ctx, { ...base, currency_code: "usd" })).toBe(true)
      expect(await w(ctx, { ...base, tax_inclusive: false })).toBe(true)
      expect(await w(ctx, { ...base, deposit: { type: "fixed", value: 0 } })).toBe(true)
      expect(await w(ctx, { ...base, cancellation_policy: { fee_type: "fixed", fee_value: 50 } })).toBe(true)
      // Another business's service: not gated here, the handler answers not_found.
      expect(await w({ ...ctx, tenantId: "ten_b" }, base)).toBe(false)
    })
    it("create-then-swap: a bookable new service is gated; a hidden one is not", async () => {
      const { id: _id, ...create } = base
      expect(await w(ctx, { ...create, price: 0 })).toBe(true)
      expect(await w(ctx, { ...create, price: 0, status: "inactive" })).toBe(false)
      expect(await w(ctx, { ...create, price: 0, online_bookable: false })).toBe(false)
      expect(await w(ctx, { ...create, price: 0, online_bookable: false, marketplace_visible: true })).toBe(true)
    })
    it("create-then-swap: making a hidden service bookable and hiding a paid one are gated; hiding a free one is not", async () => {
      expect(await w(ctx, { ...base, id: "bsvc_hidden", price: 0.001, status: "active" })).toBe(true)
      expect(await w(ctx, { ...base, status: "inactive" })).toBe(true)
      expect(await w(ctx, { ...base, online_bookable: false })).toBe(true)
      expect(await w(ctx, { ...base, id: "bsvc_free", price: 0, deposit: undefined, status: "inactive" })).toBe(false)
    })
    it("the approval shows the old and new money terms and records what it was requested against", async () => {
      const p: any = await getCapability("bookings.services.upsert")!.preview!(ctx, { ...base, price: 8 })
      expect(p.money.old.price).toBe(10)
      expect(p.money.new.price).toBe(8)
      expect(p.price_check).toEqual(p.money.old)
    })
  })
})

describe("approver consent: the price is re-read when the approved change runs", () => {
  const { assertPriceUnchangedSinceRequest } = require("../price-approval")
  const apr = { id: "apr_1", tenant_id: "ten_a", capability: "delivery.options.update", status: "approved", preview: { price_check: { currency_code: "bhd", amount: 2.5 } } }
  // ctx.approvedExecution is set only by the pipeline; a caller's idempotency key never counts.
  const ctxFor = (key: string | null, tenantId = "ten_a") => ({ tenantId, approvedExecution: key?.startsWith("approval:") ? { approvalId: key.slice(9) } : null, idempotencyKey: key, container: { resolve: () => ({ listApprovalRequests: async (f: any) => (f.id === apr.id ? [apr] : []) }) } })
  it("runs when the price is what the person approved against", async () => {
    await expect(assertPriceUnchangedSinceRequest(ctxFor("approval:apr_1"), "delivery.options.update", { currency_code: "bhd", amount: 2.5 })).resolves.toBeUndefined()
  })
  it("refuses with price_changed when the price changed since the request", async () => {
    await expect(assertPriceUnchangedSinceRequest(ctxFor("approval:apr_1"), "delivery.options.update", { currency_code: "bhd", amount: 4 })).rejects.toMatchObject({ code: "conflict", details: { reason: "price_changed" }, message: expect.stringMatching(/price changed since this was requested/) })
  })
  it("does nothing outside an approved execution, or for another business's or capability's approval", async () => {
    await expect(assertPriceUnchangedSinceRequest(ctxFor(null), "delivery.options.update", { amount: 9 })).resolves.toBeUndefined()
    await expect(assertPriceUnchangedSinceRequest(ctxFor("client-key-123"), "delivery.options.update", { amount: 9 })).resolves.toBeUndefined()
    // A caller-chosen idempotency key that looks like an approval is not an approved execution.
    await expect(assertPriceUnchangedSinceRequest({ ...ctxFor(null), idempotencyKey: "approval:apr_1" }, "delivery.options.update", { amount: 9 })).resolves.toBeUndefined()
    await expect(assertPriceUnchangedSinceRequest(ctxFor("approval:apr_1", "ten_b"), "delivery.options.update", { amount: 9 })).resolves.toBeUndefined()
    await expect(assertPriceUnchangedSinceRequest(ctxFor("approval:apr_1"), "catalog.variants.update", { amount: 9 })).resolves.toBeUndefined()
  })
})

describe("MCP-S-02: the pipeline turns a gated part into an approval request for API clients only", () => {
  const handler = jest.fn(async (_ctx: any, i: any) => ({ id: i.id, updated: Object.keys(i).filter((k) => k !== "id") }))
  defineCapability({
    name: "zz_test.partial.update", title: "Test", description: "Test capability with a partly gated price.", action: "write",
    scope: "catalog:write", minRole: "operator", tenantScoped: true,
    input: z.object({ id: z.string(), title: z.string().optional(), price: z.number().optional() }).strict(),
    apiClientApproval: { reason: "price changes", when: (_ctx, i) => i.price !== undefined },
    handler,
  })

  function container() {
    const gov = {
      createAuditLogs: jest.fn(async (r: any) => ({ id: `aud_${Math.random()}`, ...r })),
      listIdempotencyRecords: jest.fn(async () => []),
      createIdempotencyRecords: jest.fn(async (r: any) => r),
      createApprovalRequests: jest.fn(async (r: any) => ({ id: "apr_1", ...r })),
    }
    const tenants = { listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings: {} }], retrieveTenant: async (id: string) => ({ id, settings: {} }) }
    const emit = jest.fn(async () => undefined)
    const c = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, foulad_business: NO_PLANS, [Modules.EVENT_BUS]: { emit }, logger: { error: () => undefined } } as any)[k]) }
    return { c, gov }
  }
  let n = 0
  const call = (c: any, actor: Actor, input: any, opts: any = { channel: "mcp" }) =>
    invoke(c, actor, { capability: "zz_test.partial.update", tenant: "ten_a", input, idempotency_key: `idem-key-${++n}` }, opts)
  const ai: Actor = { type: "api_client", id: "apic_1", scopes: ["catalog:write"], platformAdmin: false, memberships: { ten_a: "manager" } }
  const person: Actor = { type: "user", id: "user_1", scopes: "*", platformAdmin: false, memberships: { ten_a: "operator" } }
  beforeEach(() => handler.mockClear())

  it("an API client's price change returns pending_approval and changes nothing", async () => {
    const { c, gov } = container()
    const r = await call(c, ai, { id: "v1", price: 0.01 })
    expect(r.status).toBe("pending_approval")
    expect(r.approval_id).toBe("apr_1")
    expect(handler).not.toHaveBeenCalled()
    expect(gov.createApprovalRequests).toHaveBeenCalledWith(expect.objectContaining({ capability: "zz_test.partial.update", requested_by_type: "api_client", requested_by_id: "apic_1", input: { id: "v1", price: 0.01 } }))
    expect(gov.createAuditLogs).toHaveBeenCalledWith(expect.objectContaining({ status: "pending_approval" }))
  })

  it("an API client's non-price edit runs directly", async () => {
    const { c, gov } = container()
    const r = await call(c, ai, { id: "v1", title: "Large" })
    expect(r.status).toBe("success")
    expect(handler).toHaveBeenCalledTimes(1)
    expect(gov.createApprovalRequests).not.toHaveBeenCalled()
  })

  it("a person's own price edit runs directly", async () => {
    const { c, gov } = container()
    const r = await call(c, person, { id: "v1", price: 12 }, { channel: "app" })
    expect(r.status).toBe("success")
    expect(handler).toHaveBeenCalledTimes(1)
    expect(gov.createApprovalRequests).not.toHaveBeenCalled()
  })

  it("the approved execution runs the change", async () => {
    const { c, gov } = container()
    const r = await invoke(c, ai, { capability: "zz_test.partial.update", tenant: "ten_a", input: { id: "v1", price: 0.01 } }, { channel: "app", approvedExecution: { approvalId: "apr_1" } })
    expect(r.status).toBe("success")
    expect(handler).toHaveBeenCalledTimes(1)
    expect(gov.createApprovalRequests).not.toHaveBeenCalled()
  })

  it("a dry run by an API client previews without creating an approval", async () => {
    const { c, gov } = container()
    const r = await invoke(c, ai, { capability: "zz_test.partial.update", tenant: "ten_a", input: { id: "v1", price: 1 }, dry_run: true }, { channel: "mcp" })
    expect(r.status).toBe("dry_run")
    expect(handler).not.toHaveBeenCalled()
    expect(gov.createApprovalRequests).not.toHaveBeenCalled()
  })
})

describe("approver consent end to end: decideApproval -> pipeline ctx.approvedExecution -> price re-check", () => {
  const { assertPriceUnchangedSinceRequest } = require("../price-approval")
  // The stored price of a fake item; the handler applies a new one only if it is still what the request saw.
  const store = { price: 10 }
  const applied = jest.fn()
  defineCapability({
    name: "zz_test.price.update", title: "Test", description: "Test capability: a price change needs approval for API clients.", action: "write",
    scope: "catalog:write", minRole: "operator", tenantScoped: true,
    input: z.object({ id: z.string(), price: z.number() }).strict(),
    apiClientApproval: { reason: "price changes", when: () => true },
    preview: async (_ctx, i) => ({ old_amount: store.price, new_amount: i.price, price_check: { amount: store.price } }),
    handler: async (ctx, i) => {
      await assertPriceUnchangedSinceRequest(ctx, "zz_test.price.update", { amount: store.price })
      store.price = i.price
      applied(i.price)
      return { id: i.id, price: i.price }
    },
  })

  function container() {
    const approvals: any[] = []
    const gov = {
      createAuditLogs: jest.fn(async (r: any) => ({ id: `aud_${Math.random()}`, ...r })),
      listIdempotencyRecords: jest.fn(async () => []),
      createIdempotencyRecords: jest.fn(async (r: any) => r),
      createApprovalRequests: jest.fn(async (r: any) => { const row = { id: `apr_${approvals.length + 1}`, status: "pending", ...r }; approvals.push(row); return row }),
      listApprovalRequests: jest.fn(async (f: any) => approvals.filter((a) => a.id === f.id).map((a) => ({ ...a }))),
      updateApprovalRequests: jest.fn(async (u: any) => Object.assign(approvals.find((a) => a.id === u.id), u)),
    }
    const tenants = {
      listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings: {} }],
      retrieveTenant: async (id: string) => ({ id, settings: {} }),
      listApiClients: async (f: any) => (f.id === "apic_1" ? [{ id: "apic_1", status: "active", scopes: { scopes: ["catalog:write"] } }] : []),
      listTenantMembers: async (f: any) => (f.actor_id === "apic_1" ? [{ tenant_id: "ten_a", role: "manager", actor_type: "api_client", actor_id: "apic_1" }] : []),
    }
    const c = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, foulad_business: NO_PLANS, [Modules.EVENT_BUS]: { emit: async () => undefined }, __pg_connection__: fakeApprovalPg(() => approvals), logger: { error: () => undefined } } as any)[k]) }
    return { c, approvals }
  }
  const ai: Actor = { type: "api_client", id: "apic_1", scopes: ["catalog:write"], platformAdmin: false, memberships: { ten_a: "manager" } }
  const owner: Actor = { type: "user", id: "user_owner", scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } }
  let n = 0
  const propose = (c: any, price: number) => invoke(c, ai, { capability: "zz_test.price.update", tenant: "ten_a", input: { id: "x1", price }, idempotency_key: `e2e-key-${++n}` }, { channel: "mcp" })
  beforeEach(() => { store.price = 10; applied.mockClear() })

  it("a normal approved price change applies", async () => {
    const { c } = container()
    const p = await propose(c, 8)
    expect(p.status).toBe("pending_approval")
    expect(applied).not.toHaveBeenCalled()
    const d: any = await decideApproval(c, owner, p.approval_id!, "approve")
    expect(d.status).toBe("executed")
    expect(applied).toHaveBeenCalledWith(8)
    expect(store.price).toBe(8)
  })

  it("an approved change is refused with price_changed when the price changed after the request", async () => {
    const { c, approvals } = container()
    const p = await propose(c, 8)
    store.price = 15 // a person changed the price in the meantime
    const d: any = await decideApproval(c, owner, p.approval_id!, "approve")
    expect(d.status).toBe("failed")
    expect(d.result.error).toMatchObject({ code: "conflict", details: { reason: "price_changed" } })
    expect(d.result.error.message).toMatch(/price changed since this was requested/)
    expect(applied).not.toHaveBeenCalled()
    expect(store.price).toBe(15)
    expect(approvals[0].status).toBe("failed")
  })

  describe("a refusal that took no side effect (refund_in_progress)", () => {
    let busy: string | null = null
    defineCapability({
      name: "zz_test.refund.lock", title: "Test", description: "Test capability: refuses while a refund lock is held, with the reason set by the test.", action: "sensitive",
      scope: "catalog:write", minRole: "manager", tenantScoped: true, humanApproval: true, mcpExempt: "unit test only",
      input: z.object({ marker: z.string() }).strict(),
      handler: async (_ctx, i) => {
        if (busy) throw new FouladError("conflict", "Busy", { reason: busy })
        applied(i.marker)
        return { done: i.marker }
      },
    } as any)
    const propose2 = (c: any) => invoke(c, ai, { capability: "zz_test.refund.lock", tenant: "ten_a", input: { marker: "r1" }, idempotency_key: `rl-key-${++n}` }, { channel: "mcp" })
    beforeEach(() => { busy = null })

    it("stays pending and retryable: 409 to the approver, decision fields cleared, retry runs once the lock is free", async () => {
      const { c, approvals } = container()
      const p = await propose2(c)
      busy = "refund_in_progress"
      await expect(decideApproval(c, owner, p.approval_id!, "approve")).rejects.toMatchObject({ code: "conflict", status: 409, details: { reason: "refund_in_progress" } })
      expect(approvals[0]).toMatchObject({ status: "pending", decided_by: null, decided_at: null, result: null })
      expect(applied).not.toHaveBeenCalled()
      // The refusal is still audited as a failed invoke row.
      const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
      expect(gov.createAuditLogs.mock.calls.some(([r]: any[]) => r.status === "failed" && /conflict/.test(r.error ?? ""))).toBe(true)
      // The release itself leaves exactly one audit row with the approver, approval id, reason and capability.
      const released = gov.createAuditLogs.mock.calls.map(([r]: any[]) => r).filter((r: any) => r.error === "approval_released_no_effect")
      expect(released).toHaveLength(1)
      expect(released[0]).toMatchObject({ actor_id: "user_owner", capability: "zz_test.refund.lock", tenant_id: "ten_a", result_summary: { approval_id: p.approval_id, approver_id: "user_owner", reason: "refund_in_progress" } })
      busy = null
      const d: any = await decideApproval(c, owner, p.approval_id!, "approve")
      expect(d.status).toBe("executed")
      expect(applied).toHaveBeenCalledTimes(1)
    })

    it("does not overwrite an uncertain row set by the sweep while the refusal was being handled", async () => {
      const { c, approvals } = container()
      const p = await propose2(c)
      busy = "refund_in_progress"
      const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
      // The sweep records the started execution as uncertain before the refusal is handled.
      const realCreate = gov.createAuditLogs.getMockImplementation?.()
      gov.createAuditLogs.mockImplementation(async (row: any) => {
        if (row.status === "failed" && /conflict/.test(row.error ?? "")) {
          Object.assign(approvals[0], { status: "failed", result: { ok: false, execution: "uncertain", started_at: approvals[0].result?.started_at ?? null } })
        }
        return realCreate ? realCreate(row) : { id: "aud_x" }
      })
      // The same approver gets the stored (uncertain) outcome replayed; nothing is written over it.
      await expect(decideApproval(c, owner, p.approval_id!, "approve")).resolves.toMatchObject({ status: "failed", replayed: true })
      expect(approvals[0].status).toBe("failed")
      expect(approvals[0].result.execution).toBe("uncertain")
      expect(gov.createAuditLogs.mock.calls.some(([r]: any[]) => r.error === "approval_released_no_effect")).toBe(false)
    })

    it("a post-effect exception stays uncertain, and the allowlist holds only refund_in_progress", async () => {
      expect([...NO_SIDE_EFFECT_RETRYABLE_REASONS]).toEqual(["refund_in_progress"])
      const { c, approvals } = container()
      const p = await propose2(c)
      busy = "boom"
      const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
      const failing = gov.updateApprovalRequests.getMockImplementation?.()
      gov.updateApprovalRequests.mockImplementation(async (row: any) => {
        if (row.result?.execution === "failed") throw new Error("db down after effect")
        return failing ? failing(row) : row
      })
      await expect(decideApproval(c, owner, p.approval_id!, "approve")).rejects.toThrow(/db down/)
      expect(approvals[0].status).toBe("failed")
      expect(approvals[0].result.execution).toBe("uncertain")
    })

    it("any other refusal still ends failed", async () => {
      const { c, approvals } = container()
      const p = await propose2(c)
      busy = "something_else"
      const d: any = await decideApproval(c, owner, p.approval_id!, "approve")
      expect(d.status).toBe("failed")
      expect(approvals[0]).toMatchObject({ status: "failed", decided_by: "user_owner" })
      expect(approvals[0].result.execution).toBe("failed")
    })
  })
})
