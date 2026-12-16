const scope = {
  locs: ["sloc_main", "sloc_vend"] as string[],
  products: ["prod_a", "prod_b"] as string[],
}
jest.mock("../scope", () => ({
  TenantScope: { stockLocationIds: async () => scope.locs, assertStockLocation: jest.fn() },
  tenantCategoryIds: jest.fn(),
  scopedProductIds: async (ctx: any) => (ctx.vendorId ? scope.products.filter((p) => p === "prod_a") : scope.products),
  assertScopedProduct: jest.fn(),
  assertScopedOrder: jest.fn(),
  vendorOrderShares: jest.fn(),
  vendorProductIds: jest.fn(),
}))
const batchRun = jest.fn(async (_: any) => ({ result: {} }))
jest.mock("@medusajs/medusa/core-flows", () => ({
  ...jest.requireActual("@medusajs/medusa/core-flows"),
  batchInventoryItemLevelsWorkflow: () => ({ run: batchRun }),
}))

import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { getCapability } from "../capabilities"
import {
  BULK_MAX_ROWS, applyBulkSet, csvCell, decodeCsvBase64, loadPreview, parseInventoryCsv, parseIntCell, planBulkSet, publicPlan, savePreview, toInventoryCsv,
} from "../inventory-bulk"

/* A business with two locations (a warehouse created first, then a vending machine) and three variants:
   var_a1 (prod_a, sku A-1): 10 stocked / 4 reserved at sloc_main; var_b1 (prod_b, sku B-1): no level yet;
   var_x (prod_other, another business): must never be reachable. */
const VARIANTS = [
  { id: "var_a1", sku: "A-1", title: "Small", product_id: "prod_a", product: { title: "قهوة عربية" }, inventory_items: [{ inventory_item_id: "iitem_a1", inventory: { location_levels: [{ location_id: "sloc_main", stocked_quantity: 10, reserved_quantity: 4 }] } }] },
  { id: "var_b1", sku: "B-1", title: "One", product_id: "prod_b", product: { title: "Mug" }, inventory_items: [{ inventory_item_id: "iitem_b1", inventory: { location_levels: [] } }] },
  { id: "var_c1", sku: "C-1", title: "Oversold", product_id: "prod_b", product: { title: "Tea" }, inventory_items: [{ inventory_item_id: "iitem_c1", inventory: { location_levels: [{ location_id: "sloc_main", stocked_quantity: 2, reserved_quantity: 5 }] } }] },
  { id: "var_nt", sku: "NT", title: "Gift card", product_id: "prod_b", product: { title: "Gift" }, inventory_items: [] },
  { id: "var_x", sku: "X-1", title: "Other", product_id: "prod_other", product: { title: "Other shop" }, inventory_items: [{ inventory_item_id: "iitem_x", inventory: { location_levels: [{ location_id: "sloc_other", stocked_quantity: 5, reserved_quantity: 0 }] } }] },
]
const LOCATIONS = [
  { id: "sloc_vend", name: "Seef machine", created_at: "2026-02-01", metadata: { kind: "vending_machine", device_code: "VM-1" } },
  { id: "sloc_main", name: "Main warehouse", created_at: "2026-01-01", metadata: { kind: "warehouse" } },
]
function container() {
  const query = {
    graph: async ({ filters }: any) => ({
      data: VARIANTS.filter((v) => (filters.id ? filters.id.includes(v.id) : true) && (filters.sku ? filters.sku.includes(v.sku) : true) && (filters.product_id ? filters.product_id.includes(v.product_id) : true)),
    }),
  }
  const stock = { listStockLocations: async ({ id }: any) => LOCATIONS.filter((l) => id.includes(l.id)) }
  return {
    resolve: (k: string) => {
      if (k === ContainerRegistrationKeys.QUERY) return query
      if (k === Modules.STOCK_LOCATION) return stock
      throw new Error(`not registered: ${k}`)
    },
  }
}
const ctx = (over: any = {}) => ({ container: container(), tenantId: "ten_1", vendorId: null, actor: { type: "user", id: "user_1" }, ...over })

beforeEach(() => batchRun.mockClear())

describe("inventory.levels.bulk_set: capability definition", () => {
  it("has the same scope, role and approval rules as inventory.levels.set, and is vendor-aware", () => {
    const set = getCapability("inventory.levels.set")!
    const bulk = getCapability("inventory.levels.bulk_set")!
    expect([bulk.action, bulk.scope, bulk.minRole, bulk.tenantScoped, bulk.vendorAware]).toEqual([set.action, set.scope, set.minRole, set.tenantScoped, true])
    expect(set.apiClientApproval).toBeUndefined()
    expect(bulk.apiClientApproval).toBeUndefined()
    expect(bulk.humanApproval).toBeFalsy()
    expect(typeof bulk.preview).toBe("function")
  })

  it("accepts at most 500 strict rows with exactly one of stocked_quantity / adjust_by", () => {
    const input = getCapability("inventory.levels.bulk_set")!.input
    const row = { sku: "A-1", stocked_quantity: 5 }
    expect(input.safeParse({ rows: [row] }).success).toBe(true)
    expect(input.safeParse({ rows: Array(BULK_MAX_ROWS).fill(row) }).success).toBe(true)
    expect(input.safeParse({ rows: Array(BULK_MAX_ROWS + 1).fill(row) }).success).toBe(false)
    expect(input.safeParse({ rows: [] }).success).toBe(false)
    expect(input.safeParse({ rows: [{ sku: "A-1", stocked_quantity: 5, adjust_by: 1 }] }).success).toBe(false)
    expect(input.safeParse({ rows: [{ sku: "A-1" }] }).success).toBe(false)
    expect(input.safeParse({ rows: [{ stocked_quantity: 1 }] }).success).toBe(false)
    expect(input.safeParse({ rows: [{ sku: "A-1", stocked_quantity: -1 }] }).success).toBe(false)
    expect(input.safeParse({ rows: [{ sku: "A-1", stocked_quantity: 1, reserved_quantity: 0 }] }).success).toBe(false)
  })

  it("inventory.levels.export is a viewer read with untrusted-content marking", () => {
    const exp = getCapability("inventory.levels.export")!
    expect([exp.action, exp.scope, exp.minRole, exp.vendorAware, exp.returnsUntrustedContent]).toEqual(["read", "inventory:read", "viewer", true, true])
  })
})

describe("planBulkSet (dry run)", () => {
  it("previews before/after per row, using the default (oldest warehouse) location", async () => {
    const plan = await planBulkSet(ctx(), { rows: [{ sku: "A-1", stocked_quantity: 25 }, { variant_id: "var_b1", stocked_quantity: 3 }, { sku: "A-1", location_code: "vm-1", adjust_by: 2 }] })
    expect(plan.valid).toBe(true)
    expect(plan.default_location_id).toBe("sloc_main")
    expect(plan.rows.map((r) => [r.variant_id, r.location_id, r.before, r.after, r.status])).toEqual([
      ["var_a1", "sloc_main", 10, 25, "change"],
      ["var_b1", "sloc_main", 0, 3, "change"],
      ["var_a1", "sloc_vend", 0, 2, "change"],
    ])
    expect(plan.counts).toEqual({ rows: 3, changes: 3, unchanged: 0, errors: 0, created_levels: 2 })
    const pub = publicPlan(plan)
    expect(JSON.stringify(pub)).not.toMatch(/_item|_exists|iitem_/)
  })

  it("never goes below zero or below reserved stock, and reports every problem per row", async () => {
    const plan = await planBulkSet(ctx(), {
      rows: [
        { sku: "A-1", stocked_quantity: 3 }, // reserved 4
        { sku: "A-1", location_id: "sloc_vend", adjust_by: -1 }, // 0 - 1
        { sku: "X-1", stocked_quantity: 1 }, // another business
        { variant_id: "var_x", stocked_quantity: 1 },
        { sku: "NT", stocked_quantity: 1 },
        { sku: "B-1", location_id: "sloc_other", stocked_quantity: 1 },
        { sku: "B-1", location_code: "Nowhere", stocked_quantity: 1 },
        { sku: "B-1", stocked_quantity: 1 },
        { variant_id: "var_b1", stocked_quantity: 2 },
        { sku: "A-1", variant_id: "var_b1", stocked_quantity: 2 },
      ],
    })
    expect(plan.valid).toBe(false)
    expect(plan.rows.map((r) => r.error?.reason ?? r.status)).toEqual([
      "below_reserved", "negative_stock", "variant_not_found", "variant_not_found", "inventory_not_managed",
      "location_not_found", "location_not_found", "change", "duplicate_row", "sku_variant_mismatch",
    ])
    for (const r of plan.rows.filter((x) => x.error)) {
      expect(r.error!.user_message.en.length).toBeGreaterThan(5)
      expect(r.error!.user_message.ar).toMatch(/[\u0600-ۿ]/)
    }
    // Another business's variant is never described (no title, no stock).
    expect(plan.rows[2]).toMatchObject({ variant_id: null, before: null, after: null })
    expect(JSON.stringify(plan.rows[3])).not.toMatch(/Other shop|sloc_other/)
  })

  it("an oversold item may be left unchanged or restocked, but never lowered further", async () => {
    const plan = await planBulkSet(ctx(), { rows: [{ sku: "C-1", stocked_quantity: 2 }] })
    expect(plan.rows[0]).toMatchObject({ status: "unchanged", before: 2, reserved: 5 })
    const up = await planBulkSet(ctx(), { rows: [{ sku: "C-1", adjust_by: 1 }] })
    expect(up.rows[0]).toMatchObject({ status: "change", after: 3 })
    const down = await planBulkSet(ctx(), { rows: [{ sku: "C-1", stocked_quantity: 1 }] })
    expect(down.rows[0].error?.reason).toBe("below_reserved")
  })

  it("an unchanged quantity is reported as unchanged", async () => {
    const plan = await planBulkSet(ctx(), { rows: [{ sku: "A-1", stocked_quantity: 10 }, { sku: "A-1", location_id: "sloc_vend", adjust_by: 0 }] })
    expect(plan.rows.map((r) => r.status)).toEqual(["unchanged", "change"]) // no level at sloc_vend yet: created at 0
  })

  it("a marketplace vendor seat reaches only its own products", async () => {
    const plan = await planBulkSet(ctx({ vendorId: "ven_1" }), { rows: [{ sku: "A-1", stocked_quantity: 11 }, { sku: "B-1", stocked_quantity: 1 }] })
    expect(plan.rows.map((r) => r.error?.reason ?? r.status)).toEqual(["change", "variant_not_found"])
  })

  it("refuses a default_location_id outside the business", async () => {
    await expect(planBulkSet(ctx(), { rows: [{ sku: "A-1", stocked_quantity: 1 }], default_location_id: "sloc_other" })).rejects.toMatchObject({ code: "not_found" })
  })

  it("a business without stock locations gets no_stock_location", async () => {
    const saved = scope.locs
    scope.locs = []
    try {
      const plan = await planBulkSet(ctx(), { rows: [{ sku: "A-1", stocked_quantity: 1 }] })
      expect(plan.rows[0].error?.reason).toBe("no_stock_location")
    } finally {
      scope.locs = saved
    }
  })
})

describe("applyBulkSet", () => {
  it("is all or nothing: one invalid row means nothing is written", async () => {
    const e: any = await applyBulkSet(ctx(), { rows: [{ sku: "A-1", stocked_quantity: 20 }, { sku: "A-1", location_id: "sloc_vend", adjust_by: -5 }] }).catch((x) => x)
    expect(e.code).toBe("invalid_input")
    expect(e.details.reason).toBe("bulk_rows_invalid")
    expect(e.details.counts).toMatchObject({ rows: 2, errors: 1 })
    expect(e.details.errors).toEqual([expect.objectContaining({ row: 2, reason: "negative_stock" })])
    expect(e.toJSON().user_message.ar).toMatch(/[\u0600-ۿ]/)
    expect(batchRun).not.toHaveBeenCalled()
  })

  it("writes every change in one workflow run (updates existing levels, creates missing ones) and skips unchanged rows", async () => {
    const out = await applyBulkSet(ctx(), { rows: [{ sku: "A-1", adjust_by: 5 }, { sku: "B-1", stocked_quantity: 7 }, { sku: "A-1", location_id: "sloc_vend", stocked_quantity: 0 }] })
    expect(batchRun).toHaveBeenCalledTimes(1)
    expect(batchRun.mock.calls[0][0].input).toEqual({
      update: [{ inventory_item_id: "iitem_a1", location_id: "sloc_main", stocked_quantity: 15 }],
      create: [
        { inventory_item_id: "iitem_b1", location_id: "sloc_main", stocked_quantity: 7 },
        { inventory_item_id: "iitem_a1", location_id: "sloc_vend", stocked_quantity: 0 },
      ],
      delete: [],
    })
    expect(out.counts).toEqual({ rows: 3, updated: 1, created_levels: 2, unchanged: 0 })
    expect(out.rows[0]).toMatchObject({ before: 10, after: 15, status: "change" })
  })

  it("two concurrent applies with the same idempotency key write once (adjust_by is never applied twice)", async () => {
    const lvl = VARIANTS[0].inventory_items[0].inventory.location_levels[0]
    const saved = lvl.stocked_quantity
    batchRun.mockImplementation(async ({ input }: any) => {
      await new Promise((r) => setTimeout(r, 20))
      for (const u of input.update) if (u.inventory_item_id === "iitem_a1" && u.location_id === "sloc_main") lvl.stocked_quantity = u.stocked_quantity
      return { result: {} }
    })
    try {
      const c = ctx({ idempotencyKey: "same-key-0001" })
      const input = { rows: [{ sku: "A-1", adjust_by: 5 }] }
      const [a, b] = await Promise.allSettled([applyBulkSet(c, input), applyBulkSet({ ...c }, input)])
      expect(batchRun).toHaveBeenCalledTimes(1)
      expect(lvl.stocked_quantity).toBe(saved + 5)
      const ok = [a, b].filter((x) => x.status === "fulfilled") as PromiseFulfilledResult<any>[]
      const no = [a, b].filter((x) => x.status === "rejected") as PromiseRejectedResult[]
      expect(ok).toHaveLength(1)
      expect(no[0].reason).toMatchObject({ code: "conflict", details: { reason: "already_applied", result: { counts: { updated: 1 } } } })
      // A later retry with the same key still never writes; a different input with the same key is a conflict.
      await expect(applyBulkSet(c, input)).rejects.toMatchObject({ details: { reason: "already_applied" } })
      await expect(applyBulkSet(c, { rows: [{ sku: "A-1", adjust_by: 6 }] })).rejects.toMatchObject({ code: "idempotency_conflict" })
      expect(batchRun).toHaveBeenCalledTimes(1)
      // A different key is a new batch.
      await applyBulkSet(ctx({ idempotencyKey: "other-key-0002" }), input)
      expect(lvl.stocked_quantity).toBe(saved + 10)
    } finally {
      lvl.stocked_quantity = saved
      batchRun.mockImplementation(async () => ({ result: {} }))
    }
  })

  it("a failed apply releases its claim so the same key can be retried", async () => {
    const c = ctx({ idempotencyKey: "retry-key-0003" })
    await expect(applyBulkSet(c, { rows: [{ sku: "A-1", stocked_quantity: 1 }] })).rejects.toMatchObject({ details: { reason: "bulk_rows_invalid" } })
    batchRun.mockImplementationOnce(async () => { throw new Error("db down") })
    await expect(applyBulkSet(c, { rows: [{ sku: "B-1", stocked_quantity: 4 }] })).rejects.toThrow("db down")
    await expect(applyBulkSet(c, { rows: [{ sku: "B-1", stocked_quantity: 4 }] })).resolves.toMatchObject({ applied: true })
  })

  it("does not run the workflow when nothing changes", async () => {
    const out = await applyBulkSet(ctx(), { rows: [{ sku: "A-1", stocked_quantity: 10 }] })
    expect(batchRun).not.toHaveBeenCalled()
    expect(out.counts).toEqual({ rows: 1, updated: 0, created_levels: 0, unchanged: 1 })
  })
})

describe("CSV import parsing", () => {
  it("reads English headers, quotes, CRLF and a BOM; ignores extra columns and blank lines", () => {
    const p = parseInventoryCsv('\uFEFFsku,product,quantity,location\r\nA-1,"Coffee, large",12,Main warehouse\r\n\r\nB-1,"Mug ""blue""",0,\r\n')
    expect(p.rows).toEqual([
      { line: 2, sku: "A-1", location_code: "Main warehouse", stocked_quantity: 12 },
      { line: 4, sku: "B-1", stocked_quantity: 0 },
    ])
  })

  it("is Arabic-safe: Arabic headers, Arabic-Indic digits, Arabic comma or semicolon, direction marks", () => {
    const p = parseInventoryCsv("رمز المنتج\u061Bالكمية\nA-1;١٢\n\u200FB-1\u200F;۳\n".replace(/\u061B/g, ";"))
    expect(p.rows.map((r) => [r.sku, r.stocked_quantity])).toEqual([["A-1", 12], ["B-1", 3]])
    const q = parseInventoryCsv("sku\u060Cadjust\nقهوة-١\u060C-٥\n")
    expect(q.rows).toEqual([{ line: 2, sku: "قهوة-١", adjust_by: -5 }])
    expect(parseIntCell("\u2212 3")).toBeNull()
    expect(parseIntCell("\u22123")).toBe(-3)
    expect(parseIntCell("+7")).toBe(7)
    expect(parseIntCell("1.5")).toBeNull()
    expect(parseIntCell("1,000")).toBeNull()
  })

  it("reports row problems per CSV line", () => {
    const p = parseInventoryCsv("sku,quantity,adjust\nA-1,,\nA-2,5,1\nA-3,abc,\nA-4,-2,\n,4,\nA-5,,+2\n")
    expect(p.rows.map((r) => [r.line, r.error?.reason])).toEqual([
      [2, "missing_quantity"], [3, "both_quantity_and_adjust"], [4, "invalid_quantity"], [5, "negative_stock"], [6, "missing_variant"], [7, undefined],
    ])
  })

  it("enforces file limits: columns, row cap, size cap, UTF-8", () => {
    const code = (f: () => unknown) => { try { f(); return null } catch (e: any) { return e.details?.reason } }
    expect(code(() => parseInventoryCsv("name,price\nx,1\n"))).toBe("csv_missing_columns")
    expect(code(() => parseInventoryCsv("sku,quantity\n"))).toBe("csv_empty")
    expect(code(() => parseInventoryCsv(""))).toBe("csv_empty")
    expect(code(() => parseInventoryCsv("sku,quantity\n" + "A,1\n".repeat(BULK_MAX_ROWS + 1)))).toBe("csv_too_many_rows")
    expect(code(() => parseInventoryCsv("sku,quantity\n" + "A,1\n".repeat(BULK_MAX_ROWS)))).toBeNull()
    expect(code(() => parseInventoryCsv("sku,quantity\nA,1," + "x".repeat(600 * 1024) + "\n"))).toBe("csv_too_large")
    expect(code(() => parseInventoryCsv("sku,quantity\nA\uFFFD,1\n"))).toBe("csv_not_utf8")
    expect(code(() => parseInventoryCsv("sku,quantity\nA\uD800,1\n"))).toBe("csv_not_utf8")
    expect(code(() => parseInventoryCsv(Array.from({ length: 101 }, (_, i) => (i === 0 ? "sku" : i === 1 ? "quantity" : `c${i}`)).join(",") + "\nA,1\n"))).toBe("csv_missing_columns")
    expect(code(() => parseInventoryCsv(Array.from({ length: 100 }, (_, i) => (i === 0 ? "sku" : i === 1 ? "quantity" : `c${i}`)).join(",") + "\nA,1\n"))).toBeNull()
    expect(code(() => decodeCsvBase64(Buffer.from([0x73, 0x6b, 0x75, 0xff, 0xfe]).toString("base64")))).toBe("csv_not_utf8")
    expect(decodeCsvBase64(Buffer.from("sku,الكمية\n", "utf8").toString("base64"))).toBe("sku,الكمية\n")
  })
})

describe("CSV export", () => {
  it("guards spreadsheet formulas and round-trips through the importer", () => {
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)")
    expect(csvCell("@cmd")).toBe("'@cmd")
    expect(csvCell("a,b")).toBe('"a,b"')
    expect(csvCell(-3)).toBe("-3")
    const csv = toInventoryCsv([
      { sku: "=A-1", variant_id: "var_a1", product: "قهوة عربية\u060C كبيرة", variant: "Small", location_id: "sloc_main", location_name: "Main", stocked_quantity: 10, reserved_quantity: 4, available_quantity: 6 },
      { sku: null, variant_id: "var_b1", product: "Mug", variant: "One", location_id: "sloc_main", location_name: "Main", stocked_quantity: 0, reserved_quantity: 0, available_quantity: 0 },
    ])
    expect(csv.startsWith("\uFEFFsku,variant_id,product,variant,location,location_name,quantity,reserved,available\r\n")).toBe(true)
    const back = parseInventoryCsv(csv)
    expect(back.rows).toEqual([
      { line: 2, sku: "=A-1", variant_id: "var_a1", location_code: "sloc_main", stocked_quantity: 10 },
      { line: 3, variant_id: "var_b1", location_code: "sloc_main", stocked_quantity: 0 },
    ])
  })

  it("export capability returns CSV of the business's own levels only", async () => {
    const c = container()
    const out: any = await getCapability("inventory.levels.export")!.handler({ container: c, tenantId: "ten_1", vendorId: null, actor: { type: "user", id: "u" } as any, channel: "test", requestId: "r" }, {})
    expect(out).toMatchObject({ row_count: 2, columns: expect.arrayContaining(["sku", "quantity"]), default_location_id: "sloc_main", max_import_rows: BULK_MAX_ROWS })
    expect(out.csv).toContain("A-1,var_a1,قهوة عربية,Small,sloc_main,Main warehouse,10,4,6")
    expect(out.csv).not.toContain("sloc_other")
    await expect(getCapability("inventory.levels.export")!.handler({ container: c, tenantId: "ten_1", vendorId: null, actor: {} as any, channel: "test", requestId: "r" }, { location_id: "sloc_other" })).rejects.toMatchObject({ code: "not_found" })
  })
})

describe("import preview tokens", () => {
  const c = { resolve: () => { throw new Error("no cache") } }
  it("apply only for the same person and business, before expiry; the idempotency key is stable per token", async () => {
    const actor = { type: "user", id: "user_1" }
    const { preview_token } = await savePreview(c, "ten_1", actor, { rows: [{ variant_id: "var_a1", location_id: "sloc_main", stocked_quantity: 3 }] })
    const a = await loadPreview(c, "ten_1", actor, preview_token)
    const b = await loadPreview(c, "ten_1", actor, preview_token)
    expect(a.payload.rows).toHaveLength(1)
    expect(a.idempotency_key).toBe(b.idempotency_key)
    expect(a.idempotency_key.length).toBeLessThanOrEqual(128)
    for (const [t, who, tok] of [["ten_2", actor, preview_token], ["ten_1", { type: "user", id: "user_2" }, preview_token], ["ten_1", actor, "invp_" + "x".repeat(32)], ["ten_1", actor, "garbage"]] as const) {
      await expect(loadPreview(c, t, who, tok)).rejects.toMatchObject({ code: "conflict", details: { reason: "preview_expired" } })
    }
  })
})
