import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { z } from "zod"
import { sendError } from "../../../../lib/foulad/http"
import { FouladError } from "../../../../lib/foulad/errors"
import { listApiClients } from "../../../../lib/foulad/api-clients"
import { ConsoleIssueBody, requestConsoleIssuance } from "../../../../lib/foulad/api-client-consent"
import { adminActor, requirePlatformAdmin } from "../_helpers"

/** GET /admin/foulad/api-clients — platform console. Same data as GET /sedra/app/admin/api-clients. */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    res.json({ api_clients: await listApiClients(req.scope, await adminActor(req)) })
  } catch (e) {
    sendError(res, e)
  }
}

/** POST /admin/foulad/api-clients — platform administrators only; the key is PENDING until the owners approve it (ADR 0015). */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await adminActor(req)
    requirePlatformAdmin(actor)
    const parsed = ConsoleIssueBody.safeParse(req.body)
    if (!parsed.success) throw new FouladError("invalid_input", "Invalid API client", z.treeifyError(parsed.error))
    res.status(201).json(await requestConsoleIssuance(req.scope, actor, parsed.data))
  } catch (e) {
    sendError(res, e)
  }
}
