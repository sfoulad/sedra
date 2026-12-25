import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { sendError } from "./http"

/**
 * DELETE /admin/users/:id (Core Admin API, platform administrators) removes the user but not its Sedra seats. A person who
 * holds an owner seat of a business or seller shop is refused: move ownership first (the membership route keeps the
 * last-owner rule under the per-business lock). Refusing ANY owner seat, not only the last one, also covers two owners being
 * removed at the same time.
 */
export async function adminUserDeleteGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const id = req.params.id
    const seats = await (req.scope as any).resolve(TENANT_MODULE).listTenantMembers({ actor_type: "user", actor_id: id, role: "owner" }, { take: 500 })
    if (seats.length) {
      const vendorIds = [...new Set(seats.map((m: any) => m.vendor_id).filter(Boolean))]
      throw new FouladError("conflict", "This person owns a business or a seller shop. Make someone else an owner and remove this person's owner seat first, then delete the user.", { reason: "holds_owner_seat", tenant_ids: [...new Set(seats.map((m: any) => m.tenant_id))], ...(vendorIds.length ? { vendor_ids: vendorIds } : {}) })
    }
    next()
  } catch (e) {
    sendError(res, e)
  }
}
