import { z } from "zod"
import "../../../../../../../lib/foulad/capabilities"
import { appRoute } from "../../../../_route"
import { invoke, resolveTenant } from "../../../../../../../lib/foulad/pipeline"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { getCapability } from "../../../../../../../lib/foulad/registry"
import { hasRole, vendorScopeIn, type Actor } from "../../../../../../../lib/foulad/authz"
import { scopeError, scopeVerdict } from "../../../../../../../lib/foulad/scope-policy"
import { qaScopeError } from "../../../../../../../lib/foulad/qa-scope"
import { CSV_MAX_BYTES, decodeCsvBase64, loadPreview, parseInventoryCsv, savePreview, type BulkRowInput } from "../../../../../../../lib/foulad/inventory-bulk"

/**
 * POST …/inventory/import — CSV stock import for the Sedra app (two calls, same rules as inventory.levels.bulk_set).
 *
 * 1. Preview: { csv | csv_base64, default_location_id?, note? } → per-row preview (before, after, errors) and, when
 *    every row is valid, a `preview_token` (30 minutes, this person and this business only). Nothing changes.
 * 2. Apply:   { preview_token } → applies exactly the previewed rows, all or nothing, against current stock.
 *    Repeating the same apply call returns the stored result (status "replayed"); it is never applied twice.
 *
 * CSV: header row with sku (or variant_id), quantity (or adjust), optional location (id, code or exact name);
 * UTF-8 (BOM optional), comma / semicolon / tab / Arabic comma, Arabic-Indic digits accepted; at most 500 rows
 * and 512 KB. Operators, managers and owners (inventory:write); marketplace vendor seats only their own products.
 */
const Body = z.object({
  csv: z.string().max(CSV_MAX_BYTES).optional(),
  csv_base64: z.string().max(Math.ceil((CSV_MAX_BYTES * 4) / 3) + 8).optional(),
  default_location_id: z.string().min(1).max(100).optional(),
  note: z.string().max(500).optional(),
  preview_token: z.string().min(1).max(200).optional(),
}).strict().refine((b) => [b.csv, b.csv_base64, b.preview_token].filter((x) => x !== undefined).length === 1, "Send exactly one of csv, csv_base64 or preview_token")

/** The pipeline's tenant checks for inventory.levels.bulk_set, without running it (no rows to plan). */
async function assertMayBulkSet(req: any, actor: Actor) {
  const cap = getCapability("inventory.levels.bulk_set")!
  const t = await resolveTenant(req.scope, req.params.tenant)
  const sv = scopeVerdict(actor, cap, "direct")
  if (!sv.ok) throw scopeError(sv)
  if (t && actor.qaBlockedTenants?.includes(t.id)) throw qaScopeError("be used")
  if (t && actor.context === "merchant" && actor.platformRole && !actor.memberships[t.id]) throw new FouladError("not_a_member", `You are not a team member of "${req.params.tenant}"`)
  if (!t || !hasRole(actor, t.id, cap.minRole)) throw new FouladError("tenant_forbidden", `Not authorized for business "${req.params.tenant}" with role >= ${cap.minRole}`)
  if (vendorScopeIn(actor, t.id) && !cap.vendorAware) throw new FouladError("forbidden", "Not available to marketplace vendor accounts")
  if (t.status !== "active") throw new FouladError("forbidden", "Business is suspended; writes are disabled", { reason: "business_suspended" })
}

const fail = (r: any) => {
  throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
}

export const POST = appRoute({ body: Body, limit: 30 }, async (req, b, ctx) => {
  const actor = ctx!.actor
  if (b.preview_token) {
    const t = await resolveTenant(req.scope, req.params.tenant)
    if (!t) throw new FouladError("not_found", "Business not found")
    const { payload, idempotency_key } = await loadPreview(req.scope, t.id, actor, b.preview_token)
    // The token's idempotency key is claimed under the business's bulk lock (inventory-bulk.ts applyBulkSet), so
    // the same preview is applied at most once even when two apply calls race; the loser gets the first result.
    const r: any = await invoke(req.scope, actor, { capability: "inventory.levels.bulk_set", tenant: req.params.tenant, input: payload, idempotency_key }, { channel: "app" })
    if (!r.ok && r.error?.details?.reason === "already_applied" && r.error.details.result) {
      return { status: "replayed", ...r.error.details.result, audit_id: r.meta?.audit_id ?? null }
    }
    if (!r.ok) fail(r)
    return { status: r.status === "replayed" ? "replayed" : "applied", ...r.data, audit_id: r.meta?.audit_id ?? null }
  }

  const text = b.csv_base64 !== undefined ? decodeCsvBase64(b.csv_base64) : b.csv!
  const parsed = parseInventoryCsv(text)
  const good = parsed.rows.filter((r) => !r.error)
  const input = (rows: typeof good) => ({
    rows: rows.map(({ line, error, ...row }) => row as BulkRowInput),
    ...(b.default_location_id ? { default_location_id: b.default_location_id } : {}),
    ...(b.note ? { note: b.note } : {}),
  })

  let preview: any = { valid: true, default_location_id: null, rows: [] }
  if (good.length) {
    const r: any = await invoke(req.scope, actor, { capability: "inventory.levels.bulk_set", tenant: req.params.tenant, input: input(good), dry_run: true }, { channel: "app" })
    if (!r.ok) fail(r)
    preview = r.data.preview
  } else {
    // Every row failed to parse: still confirm the caller may update this business's stock (the same scope, role
    // and vendor rule as inventory.levels.bulk_set) before answering.
    await assertMayBulkSet(req, actor)
  }

  // Merge capability rows (valid CSV rows, in order) with CSV parse errors, keyed by CSV line.
  const byLine = new Map<number, any>()
  good.forEach((g, i) => byLine.set(g.line, { ...preview.rows[i], line: g.line }))
  for (const r of parsed.rows.filter((x) => x.error)) {
    byLine.set(r.line, { line: r.line, variant_id: r.variant_id ?? null, sku: r.sku ?? null, location_id: null, mode: r.adjust_by !== undefined ? "adjust" : "set", requested: null, before: null, reserved: null, after: null, status: "error", error: r.error })
  }
  const rows = [...byLine.values()].sort((a, b) => a.line - b.line).map((r, i) => ({ ...r, row: i + 1 }))
  const errors = rows.filter((r) => r.status === "error")
  const counts = {
    rows: rows.length,
    changes: rows.filter((r) => r.status === "change").length,
    unchanged: rows.filter((r) => r.status === "unchanged").length,
    errors: errors.length,
    created_levels: preview.counts?.created_levels ?? 0,
  }
  const valid = errors.length === 0
  // The token stores the resolved rows (variant + location), so the apply call writes exactly what was previewed.
  const token = valid
    ? await savePreview(req.scope, (await resolveTenant(req.scope, req.params.tenant))!.id, actor, input(rows.map((r) => ({ line: r.line, variant_id: r.variant_id, location_id: r.location_id, ...(r.mode === "adjust" ? { adjust_by: r.requested } : { stocked_quantity: r.requested }) })) as any))
    : null
  return {
    status: "preview",
    valid,
    preview_token: token?.preview_token ?? null,
    expires_at: token?.expires_at ?? null,
    default_location_id: preview.default_location_id ?? null,
    counts,
    rows,
    errors: errors.map((r) => ({ line: r.line, row: r.row, sku: r.sku, variant_id: r.variant_id, ...r.error })),
  }
})
