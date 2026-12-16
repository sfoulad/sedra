import crypto from "crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { batchInventoryItemLevelsWorkflow } from "@medusajs/medusa/core-flows"
import { TenantScope, scopedProductIds } from "./scope"
import { FouladError } from "./errors"
import { inventoryEmitterEnabled, movementActor, recordAdjustment, safely } from "./erp/inventory-movement"
import { KvUnavailable, kvDel, kvGet, kvSet, withLock } from "./onboarding/kv"

/**
 * Bulk stock updates (inventory.levels.bulk_set, CSV import and export for the Sedra app).
 *
 * Rules:
 * - At most BULK_MAX_ROWS rows per batch. A row names a variant by `variant_id` or `sku` and sets an absolute
 *   `stocked_quantity` or a relative `adjust_by`, at `location_id` or the business's default stock location.
 * - Tenant isolation: only the business's own stock locations and products (narrowed to the caller's vendor for a
 *   marketplace vendor seat). Anything else reads as not found, never "forbidden".
 * - Stock never goes below zero, and never below the quantity already reserved by orders.
 * - All or nothing: if any row is invalid, nothing is written and every row's problem is reported. Valid batches
 *   are written in one workflow (create missing levels + update existing ones), which rolls back as a whole.
 */
export const BULK_MAX_ROWS = 500
export const MAX_STOCK = 1_000_000
export const CSV_MAX_BYTES = 512 * 1024
export const PREVIEW_TTL_S = 30 * 60

type Ctx = { container: any; tenantId: string | null; vendorId?: string | null; actor?: any; idempotencyKey?: string | null }

export type BulkRowInput = { variant_id?: string; sku?: string; location_id?: string; location_code?: string; stocked_quantity?: number; adjust_by?: number }

export type RowReason =
  | "variant_not_found"
  | "sku_variant_mismatch"
  | "location_not_found"
  | "no_stock_location"
  | "inventory_not_managed"
  | "duplicate_row"
  | "negative_stock"
  | "below_reserved"
  | "quantity_too_large"
  | "missing_variant"
  | "missing_quantity"
  | "both_quantity_and_adjust"
  | "invalid_quantity"
  | "invalid_row"

/** en/ar texts for each per-row reason (rendered by the app; clients branch on `reason`). */
export const ROW_REASON_TEXT: Record<RowReason, { en: string; ar: string }> = {
  variant_not_found: { en: "No product variation with this SKU or id in this business", ar: "لا يوجد صنف بهذا الرمز أو المعرّف في هذا النشاط التجاري" },
  sku_variant_mismatch: { en: "The SKU and the variant id name different variations", ar: "الرمز ومعرّف الصنف يشيران إلى صنفين مختلفين" },
  location_not_found: { en: "This stock location is not one of this business's locations", ar: "موقع المخزون هذا ليس من مواقع هذا النشاط التجاري" },
  no_stock_location: { en: "This business has no stock location yet", ar: "لا يوجد موقع مخزون لهذا النشاط التجاري بعد" },
  inventory_not_managed: { en: "Stock is not tracked for this variation", ar: "المخزون غير متتبَّع لهذا الصنف" },
  duplicate_row: { en: "The same variation and location appear more than once", ar: "الصنف والموقع نفسهما مكرّران أكثر من مرة" },
  negative_stock: { en: "Stock cannot go below zero", ar: "لا يمكن أن يقل المخزون عن صفر" },
  below_reserved: { en: "Stock cannot go below the quantity reserved for orders", ar: "لا يمكن أن يقل المخزون عن الكمية المحجوزة للطلبات" },
  quantity_too_large: { en: "The quantity is too large (at most 1,000,000)", ar: "الكمية كبيرة جدًا (الحد الأقصى 1,000,000)" },
  missing_variant: { en: "Give a SKU or a variant id", ar: "أدخل رمز الصنف أو معرّفه" },
  missing_quantity: { en: "Give a quantity or an adjustment", ar: "أدخل الكمية أو مقدار التعديل" },
  both_quantity_and_adjust: { en: "Give either a quantity or an adjustment, not both", ar: "أدخل الكمية أو مقدار التعديل\u060C وليس كليهما" },
  invalid_quantity: { en: "The quantity must be a whole number", ar: "يجب أن تكون الكمية عددًا صحيحًا" },
  invalid_row: { en: "This row could not be read", ar: "تعذّرت قراءة هذا السطر" },
}

export type RowError = { reason: RowReason; message: string; user_message: { en: string; ar: string } }
export const rowError = (reason: RowReason, message?: string): RowError => ({ reason, message: message ?? ROW_REASON_TEXT[reason].en, user_message: ROW_REASON_TEXT[reason] })

export type PlannedRow = {
  /** 1-based position in the batch (the CSV route reports CSV line numbers in `line`). */
  row: number
  line?: number
  variant_id: string | null
  sku: string | null
  product_title?: string | null
  variant_title?: string | null
  location_id: string | null
  mode: "set" | "adjust"
  requested: number
  before: number | null
  reserved: number | null
  after: number | null
  status: "change" | "unchanged" | "error"
  error?: RowError
  /** internal: inventory item and whether a level exists (not returned to clients) */
  _item?: string
  _exists?: boolean
}

export type Plan = {
  valid: boolean
  default_location_id: string | null
  counts: { rows: number; changes: number; unchanged: number; errors: number; created_levels: number }
  rows: PlannedRow[]
}

/* ---------------------------------------------------------------- stock locations */

export type TenantLocation = { id: string; name: string; code: string | null; kind: string; is_default: boolean }

/**
 * The business's stock locations, oldest first, with the default marked: a location whose metadata says
 * `sedra_default: true`, else the oldest warehouse (the one created when the business was provisioned), else the
 * oldest location.
 */
export async function tenantLocations(c: any, tenantId: string): Promise<TenantLocation[]> {
  const ids = await TenantScope.stockLocationIds(c, tenantId)
  if (!ids.length) return []
  const locs: any[] = await c.resolve(Modules.STOCK_LOCATION).listStockLocations({ id: ids }, { order: { created_at: "ASC" } } as any)
  const sorted = [...locs].sort((a, b) => new Date(a.created_at ?? 0).getTime() - new Date(b.created_at ?? 0).getTime())
  const def = sorted.find((l) => l.metadata?.sedra_default === true) ?? sorted.find((l) => (l.metadata?.kind ?? "warehouse") === "warehouse") ?? sorted[0]
  return sorted.map((l) => ({
    id: l.id,
    name: l.name ?? "",
    code: (l.metadata?.code ?? l.metadata?.device_code ?? null) as string | null,
    kind: l.metadata?.kind ?? "warehouse",
    is_default: l.id === def?.id,
  }))
}

/** Resolves a location reference from a CSV (id, code, or exact name, case-insensitive) among the business's locations. */
export function resolveLocationRef(locs: TenantLocation[], ref: string): TenantLocation | null {
  const r = ref.trim()
  if (!r) return null
  const byId = locs.find((l) => l.id === r)
  if (byId) return byId
  const low = r.toLocaleLowerCase()
  const byCode = locs.filter((l) => l.code && String(l.code).toLocaleLowerCase() === low)
  if (byCode.length === 1) return byCode[0]
  const byName = locs.filter((l) => l.name.trim().toLocaleLowerCase() === low)
  return byName.length === 1 ? byName[0] : null
}

/* ---------------------------------------------------------------- planning */

const VARIANT_FIELDS = [
  "id", "sku", "title", "product_id", "product.title",
  "inventory_items.inventory_item_id",
  "inventory_items.inventory.location_levels.location_id",
  "inventory_items.inventory.location_levels.stocked_quantity",
  "inventory_items.inventory.location_levels.reserved_quantity",
]

async function scopedVariants(ctx: Ctx, variantIds: string[], skus: string[]) {
  const query = ctx.container.resolve(ContainerRegistrationKeys.QUERY)
  const allowed = new Set(await scopedProductIds(ctx))
  const out: any[] = []
  if (variantIds.length) out.push(...((await query.graph({ entity: "variant", fields: VARIANT_FIELDS, filters: { id: variantIds } })).data ?? []))
  if (skus.length) out.push(...((await query.graph({ entity: "variant", fields: VARIANT_FIELDS, filters: { sku: skus } })).data ?? []))
  // Isolation: only variants of the caller's products (tenant, and vendor when vendor-scoped).
  const byId = new Map<string, any>()
  for (const v of out) if (v?.id && allowed.has(v.product_id)) byId.set(v.id, v)
  return byId
}

/**
 * Plans a batch without changing anything: resolves each row to a variant and a location of the business and
 * computes before/after. Row-level problems are reported per row (status "error"); the plan is `valid` only when
 * no row has an error.
 */
export async function planBulkSet(ctx: Ctx, input: { rows: (BulkRowInput & { line?: number; error?: RowError })[]; default_location_id?: string }): Promise<Plan> {
  const c = ctx.container
  const locs = await tenantLocations(c, ctx.tenantId!)
  const locIds = new Set(locs.map((l) => l.id))
  let defaultLoc: string | null = locs.find((l) => l.is_default)?.id ?? null
  if (input.default_location_id) {
    if (!locIds.has(input.default_location_id)) throw new FouladError("not_found", `Stock location ${input.default_location_id} not found in this business`, { reason: "location_not_found" })
    defaultLoc = input.default_location_id
  }

  const variantIds = [...new Set(input.rows.map((r) => r.variant_id).filter((x): x is string => !!x))]
  const skus = [...new Set(input.rows.map((r) => r.sku).filter((x): x is string => !!x))]
  const variants = await scopedVariants(ctx, variantIds, skus)
  const bySku = new Map<string, any>()
  for (const v of variants.values()) if (v.sku) bySku.set(v.sku, v)

  const seen = new Map<string, number>()
  const rows: PlannedRow[] = input.rows.map((r, i) => {
    const mode: "set" | "adjust" = r.adjust_by !== undefined && r.stocked_quantity === undefined ? "adjust" : "set"
    const base: PlannedRow = {
      row: i + 1, ...(r.line !== undefined ? { line: r.line } : {}),
      variant_id: r.variant_id ?? null, sku: r.sku ?? null,
      location_id: r.location_id ?? (r.location_code ? resolveLocationRef(locs, r.location_code)?.id ?? null : defaultLoc),
      mode, requested: (mode === "adjust" ? r.adjust_by : r.stocked_quantity) ?? 0,
      before: null, reserved: null, after: null, status: "error",
    }
    const fail = (e: RowError): PlannedRow => ({ ...base, error: e })
    if (r.error) return fail(r.error)
    if (!r.variant_id && !r.sku) return fail(rowError("missing_variant"))
    if (r.stocked_quantity === undefined && r.adjust_by === undefined) return fail(rowError("missing_quantity"))
    if (r.stocked_quantity !== undefined && r.adjust_by !== undefined) return fail(rowError("both_quantity_and_adjust"))

    const byIdV = r.variant_id ? variants.get(r.variant_id) : undefined
    const bySkuV = r.sku ? bySku.get(r.sku) : undefined
    if ((r.variant_id && !byIdV) || (r.sku && !bySkuV)) return fail(rowError("variant_not_found"))
    if (byIdV && bySkuV && byIdV.id !== bySkuV.id) return fail(rowError("sku_variant_mismatch"))
    const v = byIdV ?? bySkuV
    Object.assign(base, { variant_id: v.id, sku: v.sku ?? null, product_title: v.product?.title ?? null, variant_title: v.title ?? null })

    if (!base.location_id) return fail(rowError(r.location_code ? "location_not_found" : "no_stock_location"))
    if (!locIds.has(base.location_id)) return fail(rowError("location_not_found"))

    const key = `${v.id}|${base.location_id}`
    if (seen.has(key)) return fail(rowError("duplicate_row", `Same variation and location as row ${seen.get(key)}`))
    seen.set(key, base.row)

    const item = v.inventory_items?.[0]
    if (!item?.inventory_item_id) return fail(rowError("inventory_not_managed"))
    const lvl = (item.inventory?.location_levels ?? []).find((l: any) => l.location_id === base.location_id)
    const before = lvl ? Number(lvl.stocked_quantity) : 0
    const reserved = lvl ? Number(lvl.reserved_quantity) : 0
    const after = mode === "adjust" ? before + (r.adjust_by ?? 0) : r.stocked_quantity!
    Object.assign(base, { before, reserved, after, _item: item.inventory_item_id, _exists: !!lvl })
    if (after < 0) return fail(rowError("negative_stock", `Stock would be ${after} (current ${before})`))
    if (after > MAX_STOCK) return fail(rowError("quantity_too_large"))
    // Lowering stock below what orders already reserved is refused; leaving it unchanged or raising it (an oversold
    // item being restocked) is always allowed.
    if (after < reserved && after < before) return fail(rowError("below_reserved", `Stock would be ${after} but ${reserved} are reserved for orders`))
    return { ...base, status: after === before && lvl ? "unchanged" : "change" }
  })

  const errors = rows.filter((r) => r.status === "error").length
  return {
    valid: errors === 0,
    default_location_id: defaultLoc,
    counts: {
      rows: rows.length,
      changes: rows.filter((r) => r.status === "change").length,
      unchanged: rows.filter((r) => r.status === "unchanged").length,
      errors,
      created_levels: rows.filter((r) => r.status === "change" && !r._exists).length,
    },
    rows,
  }
}

/** Client view of a plan (drops internal fields). */
export function publicPlan(plan: Plan) {
  return {
    valid: plan.valid,
    default_location_id: plan.default_location_id,
    counts: plan.counts,
    rows: plan.rows.map(({ _item, _exists, ...r }) => r),
    errors: plan.rows.filter((r) => r.status === "error").map((r) => ({ row: r.row, ...(r.line !== undefined ? { line: r.line } : {}), sku: r.sku, variant_id: r.variant_id, ...r.error! })),
  }
}

const APPLYING_TTL_S = 10 * 60
const APPLIED_TTL_S = 7 * 24 * 3600 // as long as idempotency records are kept

function bulkInvalid(plan: Plan) {
  const p = publicPlan(plan)
  return new FouladError("invalid_input", `${plan.counts.errors} of ${plan.counts.rows} rows are invalid; nothing was changed`,
    { reason: "bulk_rows_invalid", counts: plan.counts, errors: p.errors.slice(0, BULK_MAX_ROWS) },
    { en: "Some rows have problems. Nothing was changed. Fix them and try again", ar: "بعض الأسطر فيها مشكلات. لم يتغيّر شيء. صحّحها وحاول مرة أخرى" })
}

/**
 * Runs `job` holding Medusa's own locks on the inventory items (the same keys, without a prefix, that cart and
 * order reservations and stock adjustments take), so no reservation or adjustment changes these items between
 * planning and writing. Without a locking module (unit tests) the job runs directly.
 */
export async function withInventoryItemLocks<T>(c: any, itemIds: string[], job: () => Promise<T>): Promise<T> {
  let locking: any = null
  try { locking = c.resolve(Modules.LOCKING) } catch {}
  const keys = [...new Set(itemIds.filter(Boolean))].sort()
  if (!locking?.execute || !keys.length) return job()
  // Short wait: checkout reservations on the same items take these locks too and must never stall for long.
  return locking.execute(keys, job, { timeout: 8 })
}

async function kvStrict<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn() } catch (e) {
    if (e instanceof KvUnavailable) throw new FouladError("unavailable", "Stock updates are temporarily unavailable; nothing was changed", { reason: "idempotency_store_unavailable" })
    throw e
  }
}

/**
 * Applies a batch, at most once per idempotency key:
 * 1. Under a per-business lock, the request is claimed atomically (business, caller, idempotency key). A second
 *    apply with the same key (a concurrent retry, or the same import preview token) never writes again: it gets
 *    409 `already_applied` with the first result (or `apply_in_progress`), and a different input with the same key
 *    gets `idempotency_conflict`. This closes the window before the pipeline stores its idempotency record.
 * 2. Under Medusa's locks on the affected inventory items, the batch is re-planned against current stock, refused
 *    as a whole when any row is invalid, then written in one workflow (rolled back as a whole on failure).
 * A failed apply releases its claim so the caller can retry with the same key.
 */
export async function applyBulkSet(ctx: Ctx, input: { rows: BulkRowInput[]; default_location_id?: string; note?: string }) {
  const c = ctx.container
  return withLock(c, `inventory-bulk:${ctx.tenantId}`, async () => {
    const claimKey = ctx.idempotencyKey ? `inventory-bulk-apply:${ctx.tenantId}:${actorKey(ctx.actor)}:${sha(ctx.idempotencyKey)}` : null
    const requestHash = sha(JSON.stringify(input))
    if (claimKey) {
      const prev: any = await kvStrict(() => kvGet(c, claimKey, true))
      if (prev) {
        if (prev.h !== requestHash) throw new FouladError("idempotency_conflict", "idempotency_key was already used with a different request")
        if (prev.state === "done") {
          throw new FouladError("conflict", "This batch was already applied; nothing was changed again", { reason: "already_applied", result: prev.result },
            { en: "These stock changes were already saved", ar: "تم حفظ تغييرات المخزون هذه من قبل" })
        }
        throw new FouladError("conflict", "This batch is being applied; try again shortly", { reason: "apply_in_progress" },
          { en: "These stock changes are being saved. Try again shortly", ar: "يجري حفظ تغييرات المخزون هذه. حاول مرة أخرى بعد قليل" })
      }
      await kvStrict(() => kvSet(c, claimKey, { h: requestHash, state: "applying" }, APPLYING_TTL_S, true))
    }
    let written = false
    try {
      const first = await planBulkSet(ctx, input)
      if (!first.valid) throw bulkInvalid(first)
      const locked = first.rows.map((r) => r._item!).filter(Boolean)
      const result = await withInventoryItemLocks(c, locked, async () => {
        const plan = await planBulkSet(ctx, input)
        if (!plan.valid) throw bulkInvalid(plan)
        const lockedSet = new Set(locked)
        if (plan.rows.some((r) => r._item && !lockedSet.has(r._item))) {
          throw new FouladError("conflict", "The catalog changed while applying; nothing was changed. Try again", { reason: "inventory_changed" })
        }
        const changes = plan.rows.filter((r) => r.status === "change")
        const create = changes.filter((r) => !r._exists).map((r) => ({ inventory_item_id: r._item!, location_id: r.location_id!, stocked_quantity: r.after! }))
        const update = changes.filter((r) => r._exists).map((r) => ({ inventory_item_id: r._item!, location_id: r.location_id!, stocked_quantity: r.after! }))
        if (create.length || update.length) await batchInventoryItemLevelsWorkflow(c).run({ input: { create, update, delete: [] } as any })
        written = true
        // Inventory movement ledger (SEDRA_ERP_INVENTORY_EMITTER, default off): one adjustment per changed row, under the item locks held here.
        if (inventoryEmitterEnabled()) {
          const batch = ctx.idempotencyKey ? `bulk:${ctx.tenantId}:${sha(ctx.idempotencyKey)}` : `bulk:${crypto.randomUUID()}`
          for (const r of changes) {
            await safely(c, "inventory.levels.bulk_set", () => recordAdjustment(c, { tenantId: ctx.tenantId!, variantId: r.variant_id, sku: r.sku, inventoryItemId: r._item!, locationId: r.location_id!, before: r.before ?? 0, after: r.after!, key: `${batch}:${r.row}`, actor: movementActor(ctx.actor), note: input.note }))
          }
        }
        const p = publicPlan(plan)
        return {
          applied: true,
          counts: { rows: plan.counts.rows, updated: update.length, created_levels: create.length, unchanged: plan.counts.unchanged },
          rows: p.rows.map(({ error, ...r }) => r),
        }
      })
      // Written changes are never undone; if recording the claim fails it simply expires after APPLYING_TTL_S.
      if (claimKey) await kvSet(c, claimKey, { h: requestHash, state: "done", result }, APPLIED_TTL_S).catch(() => {})
      return result
    } catch (e) {
      // Release the claim only when nothing was written (e.g. the lock lease was lost after the workflow wrote):
      // otherwise a retry within APPLYING_TTL_S could apply adjust_by rows a second time.
      if (claimKey && !written) await kvDel(c, claimKey)
      throw e
    }
  }, 30)
}

/* ---------------------------------------------------------------- CSV */

const BIDI_AND_ZW = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u0000]/g
const ARABIC_DIGITS: Record<string, string> = {}
for (let i = 0; i < 10; i++) { ARABIC_DIGITS[String.fromCharCode(0x0660 + i)] = String(i); ARABIC_DIGITS[String.fromCharCode(0x06f0 + i)] = String(i) }

/** Cleans a CSV cell: removes direction marks and zero-width characters (common in Arabic spreadsheets) and trims. */
export const cleanCell = (s: string) => s.replace(BIDI_AND_ZW, "").trim()

/** Parses a whole number written with Latin, Arabic-Indic or Eastern Arabic-Indic digits ("+5", "-3", "١٢"). */
export function parseIntCell(raw: string): number | null {
  const s = cleanCell(raw).replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => ARABIC_DIGITS[d]).replace(/^\u2212/, "-")
  if (!/^[+-]?\d{1,9}$/.test(s)) return null
  return Number(s)
}

/** A cell written by the export with a protective leading apostrophe (spreadsheet formula guard) reads back as-is. */
const unguard = (s: string) => (/^'[=+\-@\t\r]/.test(s) ? s.slice(1) : s)

/** RFC 4180 CSV parser (quoted fields, doubled quotes, CRLF/LF/CR line ends). Returns rows with their 1-based line. */
export function parseCsvText(text: string, delimiter: string): { line: number; cells: string[] }[] {
  const out: { line: number; cells: string[] }[] = []
  let cells: string[] = []
  let cell = ""
  let quoted = false
  let line = 1
  let rowLine = 1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++ } else quoted = false
      } else {
        if (ch === "\n") line++
        cell += ch
      }
      continue
    }
    if (ch === '"' && cell.trim() === "") { quoted = true; cell = ""; continue }
    if (ch === delimiter) { cells.push(cell); cell = ""; continue }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++
      cells.push(cell); out.push({ line: rowLine, cells }); cells = []; cell = ""
      line++; rowLine = line
      continue
    }
    cell += ch
  }
  if (cell !== "" || cells.length) { cells.push(cell); out.push({ line: rowLine, cells }) }
  return out
}

const HEADER_ALIASES: Record<"sku" | "variant_id" | "quantity" | "adjust" | "location", string[]> = {
  sku: ["sku", "sku code", "رمز المنتج", "رمز الصنف", "الرمز", "رمز"],
  variant_id: ["variant_id", "variant id", "معرف الصنف", "معرّف الصنف"],
  quantity: ["quantity", "stocked_quantity", "stock", "qty", "الكمية", "المخزون"],
  adjust: ["adjust", "adjust_by", "adjustment", "تعديل", "التعديل"],
  location: ["location", "location_id", "location code", "location_code", "الموقع", "رمز الموقع"],
}
const normHeader = (h: string) => cleanCell(h).toLocaleLowerCase().replace(/[\s_]+/g, " ").trim()
/** Normalised header names per column, computed once. */
const HEADER_SETS = (Object.entries(HEADER_ALIASES) as [keyof typeof HEADER_ALIASES, string[]][]).map(([k, names]) => [k, new Set(names.map(normHeader))] as const)
export const CSV_MAX_HEADER_CELLS = 100

export type CsvParse = {
  delimiter: string
  columns: Partial<Record<keyof typeof HEADER_ALIASES, number>>
  rows: (BulkRowInput & { line: number; error?: RowError })[]
}

/**
 * Reads an inventory CSV. Columns (header row required, any order, extra columns ignored):
 * `sku` and/or `variant_id`; `quantity` (absolute) and/or `adjust` (relative, one per row); optional `location`
 * (stock location id, code or exact name). Arabic header names are accepted. Delimiter: comma, semicolon, tab or
 * Arabic comma, detected from the header. Throws invalid_input for file-level problems; row problems are reported
 * per row.
 */
export function parseInventoryCsv(text: string): CsvParse {
  if (Buffer.byteLength(text, "utf8") > CSV_MAX_BYTES) throw new FouladError("invalid_input", `The file is larger than ${CSV_MAX_BYTES / 1024} KB`, { reason: "csv_too_large", max_bytes: CSV_MAX_BYTES }, CSV_TEXT.csv_too_large)
  // Lone surrogates (not well-formed UTF-16) and replacement characters both mean the bytes were not UTF-8 text.
  if (!isWellFormed(text) || text.includes("\uFFFD")) throw new FouladError("invalid_input", "The file is not valid UTF-8 text", { reason: "csv_not_utf8" }, CSV_TEXT.csv_not_utf8)
  const body = text.replace(/^\uFEFF/, "")
  const firstLine = body.split(/\r\n|\n|\r/, 1)[0] ?? ""
  const delimiter = [",", ";", "\t", "\u060C"].map((d) => [d, firstLine.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0]
  const all = parseCsvText(body, delimiter).filter((r) => r.cells.some((x) => cleanCell(x) !== ""))
  if (!all.length) throw new FouladError("invalid_input", "The file is empty", { reason: "csv_empty" }, CSV_TEXT.csv_empty)
  if (all[0].cells.length > CSV_MAX_HEADER_CELLS) {
    throw new FouladError("invalid_input", `The header row has more than ${CSV_MAX_HEADER_CELLS} columns`, { reason: "csv_missing_columns", max_columns: CSV_MAX_HEADER_CELLS }, CSV_TEXT.csv_missing_columns)
  }
  const header = all[0].cells.map(normHeader)
  const columns: CsvParse["columns"] = {}
  for (const [k, names] of HEADER_SETS) {
    const idx = header.findIndex((h) => names.has(h))
    if (idx >= 0) columns[k] = idx
  }
  if ((columns.sku === undefined && columns.variant_id === undefined) || (columns.quantity === undefined && columns.adjust === undefined)) {
    throw new FouladError("invalid_input", "The header row must name a sku (or variant_id) column and a quantity (or adjust) column", { reason: "csv_missing_columns", found: header.map((h) => h.slice(0, 64)) }, CSV_TEXT.csv_missing_columns)
  }
  const data = all.slice(1)
  if (!data.length) throw new FouladError("invalid_input", "The file has no rows after the header", { reason: "csv_empty" }, CSV_TEXT.csv_empty)
  if (data.length > BULK_MAX_ROWS) throw new FouladError("invalid_input", `The file has ${data.length} rows; at most ${BULK_MAX_ROWS} per import`, { reason: "csv_too_many_rows", max_rows: BULK_MAX_ROWS, rows: data.length }, CSV_TEXT.csv_too_many_rows)

  const cell = (cells: string[], k: keyof typeof HEADER_ALIASES) => (columns[k] === undefined ? "" : unguard(cleanCell(cells[columns[k]!] ?? "")))
  const rows: CsvParse["rows"] = data.map(({ line, cells }) => {
    const sku = cell(cells, "sku")
    const variant = cell(cells, "variant_id")
    const qRaw = cell(cells, "quantity")
    const aRaw = cell(cells, "adjust")
    const loc = cell(cells, "location")
    const r: CsvParse["rows"][number] = { line, ...(sku ? { sku: sku.slice(0, 64) } : {}), ...(variant ? { variant_id: variant.slice(0, 100) } : {}), ...(loc ? { location_code: loc.slice(0, 200) } : {}) }
    if (sku.length > 64 || variant.length > 100) return { ...r, error: rowError("invalid_row", "The SKU or variant id is too long") }
    if (!sku && !variant) return { ...r, error: rowError("missing_variant") }
    if (qRaw && aRaw) return { ...r, error: rowError("both_quantity_and_adjust") }
    if (!qRaw && !aRaw) return { ...r, error: rowError("missing_quantity") }
    const n = parseIntCell(qRaw || aRaw)
    if (n === null) return { ...r, error: rowError("invalid_quantity") }
    if (qRaw) {
      if (n < 0) return { ...r, error: rowError("negative_stock") }
      if (n > MAX_STOCK) return { ...r, error: rowError("quantity_too_large") }
      return { ...r, stocked_quantity: n }
    }
    if (Math.abs(n) > MAX_STOCK) return { ...r, error: rowError("quantity_too_large") }
    return { ...r, adjust_by: n }
  })
  return { delimiter, columns, rows }
}

export const CSV_TEXT = {
  csv_too_large: { en: "The file is too large. Import at most 500 rows (512 KB) at a time", ar: "الملف كبير جدًا. استورد 500 سطر (512 كيلوبايت) كحد أقصى في كل مرة" },
  csv_not_utf8: { en: "Save the file as CSV UTF-8 and try again", ar: "احفظ الملف بصيغة CSV UTF-8 وحاول مرة أخرى" },
  csv_empty: { en: "The file has no stock rows", ar: "لا يحتوي الملف على أسطر مخزون" },
  csv_missing_columns: { en: "The file needs a SKU column and a quantity or adjustment column", ar: "يحتاج الملف إلى عمود رمز المنتج وعمود الكمية أو التعديل" },
  csv_too_many_rows: { en: "Import at most 500 rows at a time", ar: "استورد 500 سطر كحد أقصى في كل مرة" },
  preview_expired: { en: "This preview expired. Upload the file again", ar: "انتهت صلاحية هذه المعاينة. ارفع الملف مرة أخرى" },
} as const

/** String.prototype.isWellFormed (Node 20+), with a fallback: no unpaired UTF-16 surrogates. */
export function isWellFormed(text: string): boolean {
  const f = (text as any).isWellFormed
  if (typeof f === "function") return f.call(text)
  return !/[\uD800-\uDFFF]/.test(text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))
}

/** Strict UTF-8 decoding of base64 file bytes (invalid sequences are refused, never replaced). */
export function decodeCsvBase64(b64: string): string {
  const bytes = Buffer.from(b64, "base64")
  if (bytes.length > CSV_MAX_BYTES) throw new FouladError("invalid_input", `The file is larger than ${CSV_MAX_BYTES / 1024} KB`, { reason: "csv_too_large", max_bytes: CSV_MAX_BYTES }, CSV_TEXT.csv_too_large)
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw new FouladError("invalid_input", "The file is not valid UTF-8 text", { reason: "csv_not_utf8" }, CSV_TEXT.csv_not_utf8)
  }
}

/** Formula-injection guard for spreadsheet cells, and RFC 4180 quoting. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return ""
  if (typeof v === "number") return String(v)
  let s = String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",;\r\n\t\u060C]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s
}

export const EXPORT_COLUMNS = ["sku", "variant_id", "product", "variant", "location", "location_name", "quantity", "reserved", "available"] as const

/** CSV text (UTF-8 with BOM so spreadsheets show Arabic correctly, CRLF line ends) for round-trip editing. */
export function toInventoryCsv(rows: { sku: string | null; variant_id: string; product: string | null; variant: string | null; location_id: string; location_name: string | null; stocked_quantity: number; reserved_quantity: number; available_quantity: number }[]) {
  const lines = [EXPORT_COLUMNS.join(",")]
  for (const r of rows) lines.push([r.sku, r.variant_id, r.product, r.variant, r.location_id, r.location_name, r.stocked_quantity, r.reserved_quantity, r.available_quantity].map(csvCell).join(","))
  return "\uFEFF" + lines.join("\r\n") + "\r\n"
}

/* ---------------------------------------------------------------- import previews (app) */

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
const previewKey = (token: string) => `inventory-import:${sha(token)}`
const actorKey = (actor: any) => `${actor?.type}:${actor?.id}`

/** Stores a validated import (resolved rows) for PREVIEW_TTL_S and returns its single-purpose preview token. */
export async function savePreview(c: any, tenantId: string, actor: any, payload: { rows: BulkRowInput[]; default_location_id?: string; note?: string }) {
  const token = `invp_${crypto.randomBytes(24).toString("base64url")}`
  const expires = Date.now() + PREVIEW_TTL_S * 1000
  await kvSet(c, previewKey(token), { t: tenantId, a: actorKey(actor), exp: expires, payload }, PREVIEW_TTL_S)
  return { preview_token: token, expires_at: new Date(expires).toISOString() }
}

/** Loads a preview for the same business and the same person; anything else reads as expired (never confirms it exists). */
export async function loadPreview(c: any, tenantId: string, actor: any, token: string) {
  const v: any = /^invp_[\w-]{20,64}$/.test(token) ? await kvGet(c, previewKey(token)) : null
  if (!v || v.t !== tenantId || v.a !== actorKey(actor) || !(v.exp > Date.now())) {
    throw new FouladError("conflict", "The import preview expired or does not exist; upload the file again", { reason: "preview_expired" }, CSV_TEXT.preview_expired)
  }
  return { payload: v.payload as { rows: BulkRowInput[]; default_location_id?: string; note?: string }, idempotency_key: `inventory-import-${sha(token).slice(0, 48)}` }
}
