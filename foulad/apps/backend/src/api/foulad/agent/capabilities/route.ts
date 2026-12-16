import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { describeCapability, listEnabledCapabilities } from "../../../../lib/foulad/capabilities"
import { actorFromApiKey } from "../../../../lib/foulad/actor"
import { sendError } from "../../../../lib/foulad/http"
import { offeredTo, usableBy } from "../../../../lib/foulad/merchant-only"

/** GET /foulad/agent/capabilities — protocol-neutral capability catalog for the caller. */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await actorFromApiKey(req.scope, req.headers.authorization)
    // ADR 0015: platform-only capabilities are not described to credentials at all. "usable" = this credential can
    // call it: in scope, not reserved for people, and one of its businesses grants the minimum role.
    const caps = listEnabledCapabilities().filter((c) => offeredTo(actor, c)).map((c) => ({
      ...describeCapability(c),
      usable: usableBy(actor, c),
    }))
    res.json({ actor: { id: actor.id, name: actor.name, scopes: actor.scopes, memberships: actor.memberships }, capabilities: caps })
  } catch (e) {
    sendError(res, e)
  }
}
