import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { describeCapability, listEnabledCapabilities } from "../../../../lib/foulad/capabilities"
import { actorFromApiKey } from "../../../../lib/foulad/actor"
import { sendError } from "../../../../lib/foulad/http"
import { offeredTo, usableBy } from "../../../../lib/foulad/merchant-only"
import { studioEnabledForAll } from "../../../../lib/foulad/website-studio-access"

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
    // Website Studio is off by default (website-studio-access.ts): its view and design tools are usable only for listed QA businesses,
    // and the gateway offers the view only when it is.
    const studio = caps.filter((c) => c.usable && (c.name === "website.preview_render" || c.name.startsWith("website.design.")))
    if (studio.length && !(await studioEnabledForAll(req.scope, Object.keys(actor.memberships ?? {})))) for (const c of studio) c.usable = false
    res.json({ actor: { id: actor.id, name: actor.name, scopes: actor.scopes, memberships: actor.memberships }, capabilities: caps })
  } catch (e) {
    sendError(res, e)
  }
}
