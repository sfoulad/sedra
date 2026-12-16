import { z } from "zod"
import { appRoute } from "../../../../_route"
import { ChangeRequestBody, requestConsoleChange } from "../../../../../../../lib/foulad/api-client-consent"

/** POST /sedra/app/admin/api-clients/:id/change { purpose, scopes?, tenants? } — reductions apply now; expansions wait for the owners (ADR 0015). */
export const POST = appRoute({ superAdmin: true, limit: 20, body: ChangeRequestBody }, async (req, b: z.infer<typeof ChangeRequestBody>, ctx) => requestConsoleChange(req.scope, ctx!.actor, req.params.id, b))
