import { z } from "zod"
import { defineCapability } from "../registry"
import { READY_FOR, checkTransition, transitionPreparation } from "../order-preparation"

/**
 * Order preparation steps (D8b): placed -> accepted -> preparing -> ready (for pickup or dispatch), stored as Sedra
 * metadata on the order (lib/foulad/order-preparation.ts). Same role as fulfilment (operator). Marketplace vendor
 * seats move only their own share. Fulfilment, shipment and delivery stay valid from any step; cancel and "reject
 * at accept" are orders.cancel with a reason. Nothing here moves money or stock.
 */

const steps = [
  { name: "orders.accept", target: "accepted" as const, title: "Accept an order", from: "placed", what: "Accepts a placed order: the business confirms it will prepare it. To reject an order instead, cancel it with a reason (orders.cancel)." },
  { name: "orders.prepare", target: "preparing" as const, title: "Start preparing an order", from: "accepted", what: "Marks an accepted order as being prepared." },
  { name: "orders.ready", target: "ready" as const, title: "Mark an order ready", from: "preparing", what: "Marks an order being prepared as ready, for pickup by the customer or for dispatch (ready_for)." },
]

for (const s of steps) {
  const input = s.target === "ready"
    ? z.object({ order_id: z.string().min(3).max(64), ready_for: z.enum(READY_FOR).optional().describe("pickup (the customer collects it) or dispatch (it goes out for delivery)") }).strict()
    : z.object({ order_id: z.string().min(3).max(64) }).strict()
  defineCapability({
    name: s.name,
    vendorAware: true,
    title: s.title,
    description: `${s.what} Allowed only from ${s.from}; repeating the same step returns already=true. Refused with 409 (details.reason order_canceled or invalid_transition, with current_status and allowed_next). An order that already has a fulfilment reads as ready. Marketplace vendor seats move only their own items' step. Records the time and who did it; never moves money or stock. Supports dry_run.`,
    action: "write",
    scope: "orders:write",
    minRole: "operator",
    tenantScoped: true,
    input,
    preview: async (ctx, i: any) => {
      const r = await checkTransition(ctx, i.order_id, s.target)
      return { order_id: i.order_id, from: r.current.status, to: s.target, already: r.already, ...(s.target === "ready" ? { ready_for: i.ready_for ?? null } : {}) }
    },
    handler: async (ctx, i: any) => transitionPreparation(ctx, i.order_id, s.target, i.ready_for ?? null),
  })
}
