import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils"
import { registeredLines, vatFollowsRegistration } from "./vat"

/**
 * Tax point at order completion (Guardian finding on #338). VAT is decided when a cart's tax lines are calculated; a
 * cart priced before a registration's effective_from (or before its deregistration) and completed after would otherwise
 * keep the old decision, and carts with a live payment session are never recalculated (the amount the shopper
 * authorised must not change under them). So completion re-decides with decideVatNow (through registeredLines) and
 * compares with the tax lines the cart carries:
 *  - they agree: nothing changes;
 *  - they disagree: completion is REFUSED (NOT_ALLOWED, Reason: tax_point_changed) and nothing is charged or placed. A
 *    cart without a live payment session is recalculated at once, so the shopper's retry completes with the right tax. A cart
 *    with a live session is left untouched (its authorised amount is never silently changed): the shopper starts payment
 *    again, which recalculates the cart.
 * The tax point is the order's creation (completion) date, not the payment or delivery date: UNCONFIRMED by the owner.
 * Only Bahrain carts under the Sedra VAT provider are checked (other countries carry no tax lines by design).
 */
export const TAX_POINT_CHANGED = "tax_point_changed"

type Facts = { items: { id: string; product_id: string | null; taxed: boolean }[]; shipping: { id: string; taxed: boolean }[]; country: string | null; liveSession: boolean; authorised: boolean }

/** Pure decision (unit-tested): the lines whose tax lines disagree with today's decision. */
export function taxPointMismatches(facts: Pick<Facts, "items" | "shipping">, registered: { products: Set<string>; shipping: Set<string> }): string[] {
  const out: string[] = []
  for (const i of facts.items) if (i.product_id && i.taxed !== registered.products.has(i.product_id)) out.push(`item:${i.id}`)
  for (const s of facts.shipping) if (s.taxed !== registered.shipping.has(s.id)) out.push(`shipping:${s.id}`)
  return out
}

async function factsOf(pg: any, cartId: string): Promise<Facts> {
  const items = await pg.raw(
    `select li.id, li.product_id, exists (select 1 from cart_line_item_tax_line t where t.item_id = li.id and t.deleted_at is null) as taxed
       from cart_line_item li where li.cart_id = ? and li.deleted_at is null`,
    [cartId]
  )
  const shipping = await pg.raw(
    `select sm.id, exists (select 1 from cart_shipping_method_tax_line t where t.shipping_method_id = sm.id and t.deleted_at is null) as taxed
       from cart_shipping_method sm where sm.cart_id = ? and sm.deleted_at is null`,
    [cartId]
  )
  const meta = await pg.raw(
    `select lower(a.country_code) as country,
            exists (select 1 from cart_payment_collection cpc join payment_session ps on ps.payment_collection_id = cpc.payment_collection_id and ps.deleted_at is null
                     where cpc.cart_id = ca.id and cpc.deleted_at is null and ps.status <> 'canceled') as live,
            exists (select 1 from cart_payment_collection cpc join payment_session ps on ps.payment_collection_id = cpc.payment_collection_id and ps.deleted_at is null
                     where cpc.cart_id = ca.id and cpc.deleted_at is null and ps.status in ('authorized', 'captured')) as authorised
       from cart ca left join cart_address a on a.id = ca.shipping_address_id where ca.id = ?`,
    [cartId]
  )
  return { items: items.rows, shipping: shipping.rows, country: meta.rows[0]?.country ?? null, liveSession: !!meta.rows[0]?.live, authorised: !!meta.rows[0]?.authorised }
}

/** Refuses completion when the cart's tax lines no longer match the VAT decision for today (see the header). */
export async function assertTaxPointCurrent(container: any, cartId: string, now: Date = new Date()): Promise<void> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const f = await factsOf(pg, cartId)
  if (f.country !== "bh") return
  if (!(await vatFollowsRegistration(container))) return
  const registered = await registeredLines(pg, f.items.map((i) => i.product_id as string), f.shipping.map((s) => s.id), now)
  if ((registered as any).unknown?.size) throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "The VAT registration of a business in this cart is not known. Reason: tax_registration_unknown")
  const mismatches = taxPointMismatches(f, registered)
  if (!mismatches.length) return
  let recalculated = false
  if (!f.authorised) {
    const recalc = async () => {
      const { updateTaxLinesWorkflow } = require("@medusajs/medusa/core-flows")
      await updateTaxLinesWorkflow(container).run({ input: { cart_id: cartId, force_refresh_payment_collection: true } })
    }
    try {
      await recalc()
      recalculated = true
    } catch (e: any) {
      // Inside cart completion the workflow still holds the cart's lock, so the recalculation cannot run here: it is retried
      // shortly after the refusal has released the lock (never awaited; a final failure is logged and the retry is refused again).
      recalculated = true
      void (async () => {
        for (let attempt = 1; attempt <= 4; attempt++) {
          await new Promise((r) => setTimeout(r, 400 * attempt))
          try {
            await recalc()
            return
          } catch (err: any) {
            if (attempt === 4) {
              try {
                container.resolve(ContainerRegistrationKeys.LOGGER)?.error?.(`[sedra] tax_point_recalc_failed cart=${cartId}: ${String(err?.type ?? err?.code ?? err?.name ?? "Error")}`)
              } catch {}
            }
          }
        }
      })()
    }
  }
  try {
    container.resolve(ContainerRegistrationKeys.LOGGER)?.warn?.(`[sedra] cart completion refused: Reason: ${TAX_POINT_CHANGED} cart=${cartId} lines=${mismatches.length} recalculated_or_scheduled=${recalculated} live_session=${f.liveSession} authorised=${f.authorised}`)
  } catch {}
  throw new MedusaError(
    MedusaError.Types.NOT_ALLOWED,
    `The VAT on this order changed because a business's VAT registration started or ended. ${recalculated ? "The order was recalculated; please review the new total and pay again." : "Please cancel the payment and start checkout again so the order is recalculated."} Reason: ${TAX_POINT_CHANGED}`
  )
}
