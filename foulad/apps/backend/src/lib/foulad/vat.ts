import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { TENANT_MODULE } from "../../modules/tenant"
import { vatWithHistoryStatement } from "./tax-history"
import { decideVat, decideVatNow } from "./tax-decision"

/**
 * VAT registration (owner directive 2026-12-01): VAT is charged only for businesses that have recorded a VAT
 * registration, never by default. The status lives in the business's tenant settings:
 *
 *   settings.vat = { registered: boolean, number: string | null, updated_at, updated_by }
 *
 * Absent, malformed or anything but `registered === true` means NOT registered: no migration or default turns it on.
 * The Sedra tax provider (modules/tax-sedra, tp_sedra_vat) applies the Bahrain rate only to the lines of registered
 * businesses: each item follows the business that owns its product, shipping follows the storefront's business.
 */
export type VatRegistration = { registered: boolean; number: string | null }

/** Bahrain VAT account number (NBR): 15 digits. Spaces and hyphens are ignored on input. */
export const VAT_NUMBER_RE = /^\d{15}$/

const settingsOf = (t: any) => {
  const s = typeof t?.settings === "string" ? safeJson(t.settings) : t?.settings
  return s && typeof s === "object" ? s : {}
}
function safeJson(s: string) {
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

/** A business's VAT registration, from the tenant record (or its settings). Default: not registered. */
export function vatRegistrationOf(t: any): VatRegistration {
  const v = settingsOf(t).vat
  const registered = !!v && typeof v === "object" && v.registered === true
  const number = v && typeof v === "object" && typeof v.number === "string" && v.number ? v.number : null
  return { registered, number }
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const validDate = (d: unknown): d is string => {
  if (typeof d !== "string" || !DATE_ONLY.test(d)) return false
  const x = new Date(`${d}T00:00:00Z`)
  return !Number.isNaN(+x) && x.toISOString().slice(0, 10) === d
}

/** The dates (YYYY-MM-DD, business calendar dates) a VAT registration applies from and to; null = open ended. */
export type VatWindow = { effective_from: string | null; effective_to: string | null }

/** The effective dates recorded with a business's VAT registration (malformed values read as null). */
export function vatWindowOf(t: any): VatWindow {
  const v = settingsOf(t).vat
  const o = v && typeof v === "object" ? v : {}
  return { effective_from: validDate(o.effective_from) ? o.effective_from : null, effective_to: validDate(o.effective_to) ? o.effective_to : null }
}

export type VatStatusOn = VatWindow & { registered: boolean; reason: null | "never_registered" | "before_effective_from" | "after_effective_to" | "effective_from_unknown" }

/**
 * Whether the business was VAT registered ON a calendar date (an expense's or transaction's date), not today. Owner
 * decision 2026-12-05: a registration whose effective date was never recorded is NOT assumed for any past date and no
 * date is invented: such a date is `effective_from_unknown` (not registered for input VAT) until the merchant records
 * the real `effective_from`. A business that is no longer registered but recorded `effective_to` was registered up to
 * and including that date; with no `effective_to` it is treated as never registered.
 */
export function vatStatusOn(t: any, date: string): VatStatusOn {
  const w = vatWindowOf(t)
  // The expense path of the one decision function (tax-decision.ts): an unknown start is reported as not registered with
  // the reason effective_from_unknown, which callers refuse (vat_effective_from_required) rather than default.
  const d = decideVat(t, date, { basis: "expense" })
  return { ...w, registered: d.registered === true, reason: d.reason }
}

/** Normalizes a VAT number (removes spaces and hyphens); null when empty. Throws invalid_input when malformed. */
export function normalizeVatNumber(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== "string") throw new FouladError("invalid_input", "The VAT number must be text", { field: "number" })
  const n = raw.replace(/[\s-]/g, "")
  if (!n) return null
  if (!VAT_NUMBER_RE.test(n)) {
    throw new FouladError("invalid_input", "The VAT number must have 15 digits", { field: "number", reason: "invalid_vat_number" }, {
      en: "Enter the 15-digit VAT account number from your NBR registration.",
      ar: "أدخل رقم حساب ضريبة القيمة المضافة المكوّن من 15 رقمًا من تسجيلك لدى الجهاز الوطني للإيرادات.",
    })
  }
  return n
}

/**
 * Records a business's VAT registration. Only settings.vat changes. Registered businesses are charged VAT on carts
 * calculated from now on; orders already placed keep the tax they were placed with.
 */
export async function setVatRegistration(c: any, tenantId: string, input: { registered: boolean; number?: string | null; effective_from?: string | null; effective_to?: string | null; /** Flag SEDRA_TAX_REGISTRATION_HISTORY on: append a history entry in the same statement (skipped when nothing changed). */ history?: { jurisdiction: string } }, actorId: string) {
  const number = normalizeVatNumber(input.number)
  const badDate = (field: string) => new FouladError("invalid_input", `${field} must be a calendar date (YYYY-MM-DD)`, { field, reason: "invalid_effective_date" }, {
    en: "Enter the date as YYYY-MM-DD.", ar: "أدخل التاريخ بصيغة YYYY-MM-DD.",
  })
  for (const f of ["effective_from", "effective_to"] as const) if (input[f] != null && !validDate(input[f])) throw badDate(f)
  const window: VatWindow = { effective_from: input.effective_from ?? null, effective_to: input.effective_to ?? null }
  if (window.effective_to && input.registered === true) {
    throw new FouladError("invalid_input", "effective_to is the date a registration ended; it applies only when registered is false", { field: "effective_to", reason: "effective_to_requires_deregistration" })
  }
  if (window.effective_from && window.effective_to && window.effective_to < window.effective_from) {
    throw new FouladError("invalid_input", "effective_to must not be before effective_from", { field: "effective_to", reason: "invalid_effective_date" })
  }
  // A registered seller's invoices must show its VAT account number, so registering needs one.
  if (input.registered === true && !number) {
    throw new FouladError("invalid_input", "A VAT-registered business needs its VAT number", { field: "number", reason: "vat_number_required" }, {
      en: "Enter the 15-digit VAT account number from your NBR registration.",
      ar: "أدخل رقم حساب ضريبة القيمة المضافة المكوّن من 15 رقمًا من تسجيلك لدى الجهاز الوطني للإيرادات.",
    })
  }
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const vat = { registered: input.registered === true, number, ...window, updated_at: new Date().toISOString(), updated_by: actorId }
  // Only settings.vat is written, in one statement: a concurrent writer of other settings keys can't revert it, and
  // this write can't revert theirs.
  const prevWindow = vatWindowOf(t)
  const prevReg = vatRegistrationOf(t)
  const recordChanged = prevReg.registered !== vat.registered || prevReg.number !== number || prevWindow.effective_from !== window.effective_from || prevWindow.effective_to !== window.effective_to
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const withHistory = input.history && recordChanged ? vatWithHistoryStatement(t.id, JSON.stringify(vat), { jurisdiction: input.history.jurisdiction, registered: vat.registered, number, ...window, recorded_by: actorId }) : null
  const { rows } = withHistory
    ? await pg.raw(withHistory.sql, withHistory.params)
    : await pg.raw(
        `update foulad_tenant
        set settings = jsonb_set(case when jsonb_typeof(settings) = 'object' then settings else '{}'::jsonb end, '{vat}', ?::jsonb, true),
            updated_at = now()
      where id = ? and deleted_at is null
  returning id`,
        [JSON.stringify(vat), t.id]
      )
  if (!rows?.length) throw new FouladError("not_found", "Business not found")
  const previous = vatRegistrationOf(t)
  const next = vatRegistrationOf({ settings: { vat } })
  // Whether VAT is charged NOW changes (the one decision, not the bare flag): open carts are recalculated by the caller.
  const decisionChanged = decideVatNow(t).registered !== decideVatNow({ settings: { vat }, timezone: t.timezone }).registered
  // The ledger's profile carries the VAT registration: a waiting ledger is checked at once (best effort).
  await require("./erp/hooks").afterMerchantDetailsChanged(c, tenantId, "profile_updated")
  // changed: the caller starts recalcAfterVatChange once the change is recorded (route: after the audit).
  return { previous, vat: next, window, changed: previous.registered !== next.registered || decisionChanged }
}

/**
 * What the merchant still has to settle about VAT dates (read-only, tenant-scoped): `needs_effective_from` when a
 * registration (current, or ended with effective_to) has no recorded effective_from; `expenses_to_review` counts the
 * business's expenses that carry VAT on a date the registration does not cover (all VAT expenses while the date is
 * unknown). Existing records are never changed: they are flagged for the merchant to review.
 */
export async function vatReconciliationOf(c: any, t: any): Promise<{ needs_effective_from: boolean; expenses_to_review: number }> {
  const w = vatWindowOf(t)
  const v = settingsOf(t).vat
  const flagged = !!v && typeof v === "object" && v.registered === true
  const needs = (flagged || !!w.effective_to) && !w.effective_from
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select count(*)::int as n from foulad_expense where tenant_id = ? and deleted_at is null and vat_amount is not null
        and (?::text is null or expense_date < ? or (?::text is not null and expense_date > ?))`,
    [t.id, w.effective_from, w.effective_from, w.effective_to, w.effective_to])
  return { needs_effective_from: needs, expenses_to_review: rows[0]?.n ?? 0 }
}

/** The Bahrain tax region's provider (null when there is none). */
async function bahrainTaxProvider(c: any): Promise<string | null> {
  const [r] = await c.resolve(Modules.TAX).listTaxRegions({ country_code: "bh", parent_id: null }, { take: 1, select: ["id", "provider_id"] })
  return r ? r.provider_id ?? null : null
}

/** Whether VAT follows the registration now: the Bahrain tax region uses the Sedra VAT provider. */
export async function vatFollowsRegistration(c: any, providerId = "tp_sedra_vat"): Promise<boolean> {
  return (await bahrainTaxProvider(c)) === providerId
}

/**
 * Whether a business's own lines are charged VAT now: by its registration when the Bahrain tax region uses the Sedra
 * VAT provider, and always (as before) while the region is on another provider. Errors answer true.
 */
export async function chargesVat(c: any, t: any, providerId = "tp_sedra_vat"): Promise<boolean> {
  // The one decision (tax-decision.ts): a scheduled or deregistered business is not charged; unknown is never defaulted.
  const d = decideVatNow(t)
  if (d.registered === null) throw new FouladError("conflict", "The VAT registration of this business is not known", { reason: "tax_registration_unknown" })
  const registered = d.registered
  try {
    const p = await bahrainTaxProvider(c)
    if (!p) return false
    return p === providerId ? registered : true
  } catch {
    // Unknown: say VAT may be charged rather than promise there is none.
    return true
  }
}

/** What the audit log keeps of a VAT registration change: never the number itself. */
export const vatAuditOf = (v: { registered: boolean; number?: string | null }) => ({ registered: v.registered === true, number_set: !!v.number })

/* ---------------- Tax line decision (pure, unit-tested) ---------------- */

type Rate = { id?: string; rate?: number | null; name: string; code?: string | null }
export type ItemLine = { line_item: { id: string; product_id?: string | null }; rates: Rate[] }
export type ShippingLine = { shipping_line: { id: string }; rates: Rate[] }

/**
 * Tax lines for the lines whose business is VAT registered, as Medusa's system provider computes them (one line per
 * applicable rate). Lines of unregistered or unknown businesses get none: Sedra never invents VAT.
 */
export function vatTaxLines(
  itemLines: ItemLine[],
  shippingLines: ShippingLine[],
  registered: { products: Set<string>; shipping: Set<string> },
  providerId: string
) {
  const lines: any[] = []
  for (const l of itemLines) {
    const pid = l.line_item?.product_id
    if (!pid || !registered.products.has(pid)) continue
    for (const r of l.rates ?? []) lines.push({ rate_id: r.id, rate: r.rate || 0, name: r.name, code: r.code, line_item_id: l.line_item.id, provider_id: providerId })
  }
  for (const l of shippingLines) {
    if (!registered.shipping.has(l.shipping_line?.id)) continue
    for (const r of l.rates ?? []) lines.push({ rate_id: r.id, rate: r.rate || 0, name: r.name, code: r.code, shipping_line_id: l.shipping_line.id, provider_id: providerId })
  }
  return lines
}

const placeholders = (n: number) => new Array(n).fill("?").join(", ")

/**
 * Which of these products and shipping methods belong to a VAT-registered business. Products: the business that
 * owns the product (tenant-product link), so a marketplace cart is decided per line. Shipping: the business whose
 * storefront (sales channel) the cart or order belongs to.
 */
export async function registeredLines(pg: any, productIds: string[], shippingIds: string[], now: Date = new Date()) {
  const products = new Set<string>()
  const shipping = new Set<string>()
  /** Lines whose registration is unknown on the supply date: never taxed and never skipped silently (the provider fails visibly). */
  const unknown = new Set<string>()
  const tally = (set: Set<string>, r: any) => {
    const d = decideVatNow(r, now)
    if (d.registered === true) set.add(r.id)
    else if (d.registered === null) unknown.add(r.id)
  }
  const pids = [...new Set(productIds.filter(Boolean))]
  const sids = [...new Set(shippingIds.filter(Boolean))]
  if (pids.length) {
    const { rows } = await pg.raw(
      `select l.product_id as id, t.settings, t.timezone
         from foulad_tenant_foulad_tenant_product_product l
         join foulad_tenant t on t.id = l.foulad_tenant_id and t.deleted_at is null
        where l.deleted_at is null and l.product_id in (${placeholders(pids.length)})`,
      pids
    )
    for (const r of rows as any[]) tally(products, r)
  }
  if (sids.length) {
    const { rows } = await pg.raw(
      `with sm as (
         select csm.id as id, ca.sales_channel_id as sc
           from cart_shipping_method csm join cart ca on ca.id = csm.cart_id
          where csm.id in (${placeholders(sids.length)})
         union all
         select os.shipping_method_id as id, o.sales_channel_id as sc
           from order_shipping os join "order" o on o.id = os.order_id
          where os.deleted_at is null and os.shipping_method_id in (${placeholders(sids.length)})
       )
       select sm.id, t.settings, t.timezone
         from sm
         join foulad_tenant_foulad_tenant_sales_channel_sales_channel l on l.sales_channel_id = sm.sc and l.deleted_at is null
         join foulad_tenant t on t.id = l.foulad_tenant_id and t.deleted_at is null`,
      [...sids, ...sids]
    )
    for (const r of rows as any[]) tally(shipping, r)
  }
  // `unknown` is present only when some line's registration is unknown (callers must fail visibly, never default).
  return unknown.size ? { products, shipping, unknown } : { products, shipping }
}

/* ---------------- Open carts after a VAT change (N1) ---------------- */

/** Starts the recalculation of a business's open carts without waiting for it; errors are logged (counts and codes only). */
export function recalcAfterVatChange(c: any, tenantId: string): Promise<void> {
  const log = (e: any) => {
    try {
      c.resolve(ContainerRegistrationKeys.LOGGER)?.error?.(`[sedra] vat_open_carts_recalc_failed scope=business: ${String(e?.code ?? e?.name ?? "Error")}`)
    } catch {}
  }
  const p = (async () => {
    if (!(await vatFollowsRegistration(c))) return
    await recalcOpenCarts(c, { tenantId })
  })().catch(log)
  return p
}

/** At most this many open carts are recalculated per change (most recently updated first); the rest on their next change. */
export const OPEN_CART_BATCH = 200

/**
 * Open Bahrain carts (not completed, with a shipping address) that a VAT change affects: every one ("all", after the
 * tax region switch), or a business's ("tenant": carts on its storefronts or holding its products). Ids only.
 * Carts with a live (non-canceled) payment session are left alone: the shopper is paying the amount that session
 * holds, and completion charges that amount, so its tax must not change under it.
 */
export async function openCartsFor(pg: any, scope: "all" | { tenantId: string }, limit = OPEN_CART_BATCH): Promise<{ ids: string[]; capped: boolean }> {
  const tenantFilter =
    scope === "all"
      ? ""
      : `and (ca.sales_channel_id in (select l.sales_channel_id from foulad_tenant_foulad_tenant_sales_channel_sales_channel l where l.foulad_tenant_id = ? and l.deleted_at is null)
           or exists (select 1 from cart_line_item li where li.cart_id = ca.id and li.deleted_at is null
                        and li.product_id in (select p.product_id from foulad_tenant_foulad_tenant_product_product p where p.foulad_tenant_id = ? and p.deleted_at is null)))`
  const { rows } = await pg.raw(
    `select ca.id from cart ca join cart_address a on a.id = ca.shipping_address_id
      where ca.completed_at is null and ca.deleted_at is null and lower(a.country_code) = 'bh' ${tenantFilter}
        and not exists (select 1 from cart_payment_collection cpc
                          join payment_session ps on ps.payment_collection_id = cpc.payment_collection_id and ps.deleted_at is null
                         where cpc.cart_id = ca.id and cpc.deleted_at is null and ps.status <> 'canceled')
      order by ca.updated_at desc limit ?`,
    scope === "all" ? [limit + 1] : [scope.tenantId, scope.tenantId, limit + 1]
  )
  const ids = (rows as any[]).map((r) => r.id)
  return { ids: ids.slice(0, limit), capped: ids.length > limit }
}

/**
 * Recalculates the tax lines of open carts after a VAT change, so a cart priced under the old rule can't complete
 * with VAT for an unregistered business (or without it for a registered one). Capped; logs counts only; a cart that
 * fails is left for its next change and never stops the others.
 */
export async function recalcOpenCarts(c: any, scope: "all" | { tenantId: string }, limit = OPEN_CART_BATCH) {
  const logger = c.resolve(ContainerRegistrationKeys.LOGGER)
  const { updateTaxLinesWorkflow } = require("@medusajs/medusa/core-flows")
  const { ids, capped } = await openCartsFor(c.resolve(ContainerRegistrationKeys.PG_CONNECTION), scope, limit)
  let recalculated = 0
  let failed = 0
  for (const id of ids) {
    try {
      // The payment collection follows the new total (completion charges the collection's amount).
      await updateTaxLinesWorkflow(c).run({ input: { cart_id: id, force_refresh_payment_collection: true } })
      recalculated++
    } catch {
      failed++
    }
  }
  logger?.info?.(`[sedra] vat_open_carts_recalculated scope=${scope === "all" ? "all" : "business"} found=${ids.length} recalculated=${recalculated} failed=${failed} capped=${capped}`)
  return { found: ids.length, recalculated, failed, capped }
}
