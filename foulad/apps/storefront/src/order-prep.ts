/**
 * The store's preparation step (Core orders.accept / prepare / ready) shown on the My Account order page while the
 * order has not been handed over yet (delivery_status "received"). Older Core responses without
 * preparation_status show nothing, as before.
 */
export function prepLabel(t: { prep: Record<string, string> }, o: any): string | null {
  const p = o?.preparation_status
  if (o?.delivery_status !== "received" || !["accepted", "preparing", "ready"].includes(p)) return null
  const key = p === "ready" && ["pickup", "dispatch"].includes(o.preparation?.ready_for) ? `ready_${o.preparation.ready_for}` : p
  return t.prep[key] ?? null
}
