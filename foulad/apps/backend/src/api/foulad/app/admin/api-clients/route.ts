import { z } from "zod"
import { appRoute } from "../../_route"
import { listApiClients } from "../../../../../lib/foulad/api-clients"
import { ConsoleIssueBody, requestConsoleIssuance } from "../../../../../lib/foulad/api-client-consent"

/** GET /sedra/app/admin/api-clients?status=active|revoked — AI assistant and integration credentials (super admin). */
export const GET = appRoute({ superAdmin: true }, async (req, _b, ctx) => {
  const status = (req.query as any)?.status
  return { api_clients: await listApiClients(req.scope, ctx!.actor, { status: status === "active" || status === "revoked" ? status : undefined }) }
})

/**
 * POST /sedra/app/admin/api-clients { name, kind, purpose, preset, scopes?, tenants, expires_in_days } — super admin.
 * ADR 0015: the key is PENDING until an owner of each business approves it in the Sedra app. Token in this response only.
 */
export const POST = appRoute({ superAdmin: true, limit: 20, body: ConsoleIssueBody }, async (req, b: z.infer<typeof ConsoleIssueBody>, ctx) => requestConsoleIssuance(req.scope, ctx!.actor, b))
